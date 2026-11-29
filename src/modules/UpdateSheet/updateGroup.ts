import { isWriter } from '../../authz/rules';
import type { Actor, OrgTree } from '../../authz/types';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import { sendMessage } from '../Message/message.service';
import { postSystemMessage } from '../Message/systemMessage';
import { addComment, scope } from './updateSheet.service';
import { plainText, type ReplyBody } from './updateSheet.validation';

// ADR 0031 (replaces the T-139 card): when the order has a project group, Operation's update text is posted
// there as an ordinary message from its author. The buttons live only on My Work. A chat problem is logged
// and never fails the update or its move.

const NOT_FOUND = 'Update sheet entry not found';
/** Chat messages hold plain text up to this length. */
const CHAT_MAX = 4000;

const projectGroupId = async (orderNumber: string): Promise<string | null> =>
  (
    await prisma.conversation.findFirst({
      where: { type: 'PROJECT', project: { orderNumber } },
      select: { id: true },
    })
  )?.id ?? null;

const isMember = async (conversationId: string, userId: string): Promise<boolean> =>
  (await prisma.conversationMember.count({ where: { conversationId, userId, leftAt: null } })) > 0;

/**
 * Posts Operation's text into the order's project group, if there is one (it is never created here), and keeps
 * the newest message id in `cardMessageId` so My Work can link to it. `key` makes a retry post nothing twice.
 */
export const postUpdateToGroup = async (input: {
  entryId: string;
  orderNumber: string;
  authorId: string;
  html: string;
  key: string;
}): Promise<void> => {
  try {
    const groupId = await projectGroupId(input.orderNumber);
    if (!groupId) return;
    const body = plainText(input.html).slice(0, CHAT_MAX);
    if (!body) return;
    const posted = await postSystemMessage({
      conversationId: groupId,
      senderId: input.authorId,
      clientId: `upd-msg-${input.entryId}-${input.key}`,
      body,
      type: 'TEXT',
    });
    if (posted.id !== undefined) {
      await prisma.updateSheetEntry.update({ where: { id: input.entryId }, data: { cardMessageId: posted.id } });
    }
  } catch (err) {
    console.error('Posting the update in the group failed', input.entryId, (err as Error).message);
  }
};

/**
 * Where an update's discussion is, for one reader in its scope: the order's project group (its id and the
 * newest update message only for members) or the update itself (null). Anyone outside the scope: 404.
 */
export const groupView = async (actor: Actor, tree: OrgTree, id: string) => {
  const row = await prisma.updateSheetEntry.findFirst({
    where: { AND: [{ id }, scope(actor, tree)] },
    select: { orderNumber: true, cardMessageId: true },
  });
  if (!row) throw new AppError(404, NOT_FOUND);
  const conversationId = await projectGroupId(row.orderNumber);
  if (!conversationId) return { group: null };
  const member = await isMember(conversationId, actor.id);
  return {
    group: {
      member,
      conversationId: member ? conversationId : null,
      messageId: member && row.cardMessageId !== null ? row.cardMessageId.toString() : null,
    },
  };
};

/**
 * The My Work reply box. With a project group: an ordinary message in the group, for members only (a person in
 * scope who is not a member is never added). Without one: an UpdateActivity comment. Chat is never copied into
 * the update's history.
 */
export const replyToUpdate = async (actor: Actor, tree: OrgTree, id: string, body: ReplyBody) => {
  if (!isWriter(actor)) throw new AppError(403, 'You are not allowed to do this');
  const row = await prisma.updateSheetEntry.findFirst({ where: { AND: [{ id }, scope(actor, tree)] }, select: { orderNumber: true } });
  if (!row) throw new AppError(404, NOT_FOUND);
  const conversationId = await projectGroupId(row.orderNumber);
  if (!conversationId) {
    return { kind: 'comment' as const, comment: await addComment(actor, tree, id, body.body) };
  }
  if (!(await isMember(conversationId, actor.id))) {
    throw new AppError(403, 'The discussion of this update is in the project group, and you are not a member');
  }
  const sent = await sendMessage(actor, conversationId, {
    clientId: body.clientId,
    body: body.body,
    mentionIds: [],
    mentionAll: false,
    attachments: [],
  });
  return { kind: 'message' as const, message: sent.message };
};
