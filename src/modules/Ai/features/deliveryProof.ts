import { randomUUID } from 'crypto';
import { z } from 'zod';
import { canSeeProject, isSalesMember, isWriter } from '../../../authz/rules';
import type { Actor, OrgTree } from '../../../authz/types';
import AppError from '../../../errors/AppError';
import { prisma } from '../../../lib/prisma';
import { getObjectBytes, headObject, presignUpload, UPLOAD_URL_TTL_SECONDS } from '../../../lib/storage';
import { REF_PROFILE_SELECT, refOf } from '../../Project/project.service';
import { deniedProject } from '../../Work/work.holding';
import { registerAiFeature } from '../ai.registry';

// T-315 / ADR 0063 §9 item 5: the delivery proof check. Sales uploads the Fiverr "Delivered" screenshot of an order
// (presigned PUT, images only, 5 MB), then asks the AI whether it shows the word Delivered, this order's number and
// this project's profile name. The result is shown only; the order status is never changed (KAM still sets Delivered).
// The image is read from S3 inside the worker job and sent as inline data; its bytes are never stored or logged.

export const DELIVERY_PROOF = 'deliveryProof';
export const PROOF_MAX_BYTES = 5 * 1024 * 1024;
export const PROOF_TYPES = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' } as const;
type ProofType = keyof typeof PROOF_TYPES;
const PROOF_PREFIX = 'delivery-proof';
const NOT_FOUND = 'Project not found';

export const proofUploadSchema = z
  .object({
    projectId: z.string().uuid(),
    contentType: z.string().min(1).max(100),
    size: z.number().int().positive(),
  })
  .strict();
export type ProofUploadBody = z.infer<typeof proofUploadSchema>;

const inputSchema = z.object({ orderId: z.string().uuid(), key: z.string().min(1).max(200) }).strict();
type ProofInput = z.infer<typeof inputSchema>;

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const KEY_RE = new RegExp(`^${PROOF_PREFIX}/(${UUID})/${UUID}\\.(png|jpg|webp)$`);

/** The key is `delivery-proof/<projectId>/<uuid>.<ext>`: it names the one project the screenshot belongs to. */
export const proofKey = (projectId: string, contentType: ProofType): string => `${PROOF_PREFIX}/${projectId}/${randomUUID()}.${PROOF_TYPES[contentType]}`;
export const isProofKeyFor = (key: string, projectId: string): boolean => KEY_RE.exec(key)?.[1] === projectId;

/** Sales people (not Viewers) who can see the project. */
export const canCheckDeliveryProof = (actor: Actor, tree: OrgTree, project: Parameters<typeof refOf>[0]): boolean =>
  isWriter(actor) && isSalesMember(actor, tree) && canSeeProject(actor, tree, refOf(project));

const projectRefSelect = {
  teamId: true,
  salesPersonId: true,
  profile: REF_PROFILE_SELECT,
  assignees: { select: { userId: true } },
} as const;

/** POST /ai/delivery-proof/upload-url: a presigned PUT for one screenshot of this project. */
export const createDeliveryProofUpload = async (actor: Actor, tree: OrgTree, body: ProofUploadBody) => {
  const project = await prisma.project.findUnique({ where: { id: body.projectId }, select: projectRefSelect });
  if (!project || !canCheckDeliveryProof(actor, tree, project)) throw await deniedProject(actor, tree, project ? body.projectId : null, NOT_FOUND);
  if (!(body.contentType in PROOF_TYPES)) throw new AppError(400, 'Only PNG, JPEG or WebP images are allowed');
  if (body.size > PROOF_MAX_BYTES) throw new AppError(400, 'The screenshot must be 5 MB or smaller');
  const contentType = body.contentType as ProofType;
  const key = proofKey(body.projectId, contentType);
  const url = await presignUpload(key, contentType, body.size);
  return { url, key, method: 'PUT', headers: { 'Content-Type': contentType }, expiresIn: UPLOAD_URL_TTL_SECONDS };
};

/** The image type from its first bytes, so a file that only claims to be an image is refused. */
export const sniffImage = (b: Buffer): ProofType | null => {
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
};

export type Verdict = 'yes' | 'no' | 'unclear';
export type DeliveryProofResult = { delivered: Verdict; orderIdMatches: boolean | null; profileNameMatches: boolean | null; note: string };

const tri = (v: unknown): boolean | null => (v === true || v === 'yes' ? true : v === false || v === 'no' ? false : null);

/** The model's JSON, checked and cut to the fixed shape. Throws when it is not JSON (the run is then FAILED). */
export const parseProofResult = (text: string): DeliveryProofResult => {
  const body = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('not json');
  const raw = JSON.parse(body.slice(start, end + 1)) as Record<string, unknown>;
  const d = raw.delivered;
  const delivered: Verdict = d === 'yes' || d === true ? 'yes' : d === 'no' || d === false ? 'no' : 'unclear';
  const note = typeof raw.note === 'string' ? raw.note.trim().slice(0, 300) : '';
  return { delivered, orderIdMatches: tri(raw.orderIdMatches), profileNameMatches: tri(raw.profileNameMatches), note };
};

const inputOf = (input: unknown): ProofInput | null => {
  const r = inputSchema.safeParse(input);
  return r.success ? r.data : null;
};

registerAiFeature({
  name: DELIVERY_PROOF,
  needsProject: true,
  inputSchema,
  async canRun(actor, tree, input, projectId) {
    const i = inputOf(input);
    if (!i || !projectId || !isWriter(actor) || !isSalesMember(actor, tree)) return false;
    if (!isProofKeyFor(i.key, projectId)) return false;
    const order = await prisma.order.findFirst({ where: { id: i.orderId, projectId }, select: { id: true } });
    if (!order) return false;
    const head = await headObject(i.key);
    return !!head && head.size <= PROOF_MAX_BYTES;
  },
  async build(ctx) {
    const i = inputOf(ctx.input);
    if (!i || !ctx.projectId || !isProofKeyFor(i.key, ctx.projectId)) throw new Error('bad proof input');
    const o = await ctx.db.order.findFirst({
      where: { id: i.orderId, projectId: ctx.projectId },
      select: { orderKey: true, orderNumber: true, project: { select: { profileName: true } } },
    });
    if (!o) throw new Error('order not found');
    const file = await getObjectBytes(i.key, PROOF_MAX_BYTES);
    if (!file) throw new Error('screenshot not found');
    const mimeType = sniffImage(file.bytes);
    if (!mimeType) throw new Error('not an image');
    return {
      system:
        'You check a screenshot of a Fiverr order page. Read only what is visible in the image. ' +
        'Never guess text you cannot read; when unsure, answer unclear or null.',
      task:
        'Look at the attached screenshot. Answer with one JSON object only, no other text: ' +
        '{"delivered": "yes" | "no" | "unclear" (the order is shown with the status or word Delivered), ' +
        '"orderIdMatches": true | false | null (the order number in the image equals the expected order number; null when none is visible), ' +
        '"profileNameMatches": true | false | null (the seller profile name in the image equals the expected profile name; null when none is visible), ' +
        '"note": one short sentence on what you saw}.',
      data: [{ label: 'Expected', text: `Order number: ${o.orderNumber ?? o.orderKey}\nProfile name: ${o.project.profileName ?? 'not stated'}` }],
      files: [{ mimeType, dataBase64: file.bytes.toString('base64') }],
      maxOutputTokens: 300,
    };
  },
  async finish(text) {
    return JSON.stringify(parseProofResult(text));
  },
  async view(text) {
    const result = parseProofResult(text);
    return { text: result.note, result };
  },
});
