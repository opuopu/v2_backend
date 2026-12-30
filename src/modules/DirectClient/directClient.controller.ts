import type { Request, Response } from 'express';
import AppError from '../../errors/AppError';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { NOT_FOUND, type DcCtx } from './dc.context';
import * as Admin from './dc.admin.service';
import * as Chat from './dc.chat.service';
import * as Clients from './dc.client.service';
import * as Panel from './dc.panel.service';
import * as People from './dc.people.service';
import * as V from './dc.validation';

const ctx = async (req: Request): Promise<DcCtx> => {
  if (!req.actor || !req.orgTree) throw new AppError(401, 'You are not logged in');
  return Clients.ctxOf(req.actor, req.orgTree);
};

const clientId = (req: Request): string => {
  const p = V.idParam.safeParse(req.params.id);
  if (!p.success) throw new AppError(404, NOT_FOUND);
  return p.data;
};

type Meta = { page: number; limit: number; total: number; totalPage: number };
const ok = (res: Response, message: string, data: unknown, meta?: Meta & Record<string, unknown>, statusCode = 200) =>
  sendResponse(res, { statusCode, success: true, message, data, ...(meta ? { meta } : {}) });

const handle = (message: string, run: (req: Request, c: DcCtx) => Promise<unknown>, statusCode = 200) =>
  catchAsync(async (req, res) => ok(res, message, await run(req, await ctx(req)), undefined, statusCode));

const paged = (message: string, run: (req: Request, c: DcCtx) => Promise<{ data: unknown; meta: Meta & Record<string, unknown> }>) =>
  catchAsync(async (req, res) => {
    const r = await run(req, await ctx(req));
    ok(res, message, r.data, r.meta);
  });

const sent = (run: (req: Request, c: DcCtx) => Promise<{ message: unknown; created: boolean; optedOut: boolean }>) =>
  catchAsync(async (req, res) => {
    const r = await run(req, await ctx(req));
    const message = r.created ? (r.optedOut ? 'Message queued. This client opted out of WhatsApp messages.' : 'Message queued') : 'Message already sent';
    ok(res, message, r.message, undefined, r.created ? 201 : 200);
  });

export const DirectClientController = {
  me: handle('Direct Clients access', (_req, c) => Clients.getMe(c)),
  unread: handle('Unread count', (_req, c) => Clients.getUnread(c)),
  list: paged('Clients retrieved', (req, c) => Clients.listClients(c, V.listClientsQuery.parse(req.query))),
  filters: handle('Filters', (_req, c) => Clients.getFilters(c)),
  checkNumber: handle('Number checked', (req, c) => Clients.checkNumber(c, V.phoneBody.parse(req.body ?? {}))),
  create: handle('Client added', (req, c) => Clients.createClient(c, V.createClientBody.parse(req.body ?? {})), 201),
  get: handle('Client retrieved', (req, c) => Clients.detailFor(c, clientId(req))),
  patch: handle('Client saved', (req, c) => Clients.patchClient(c, clientId(req), V.patchClientBody.parse(req.body ?? {}))),
  archive: handle('Client archived', (req, c) => Clients.setArchived(c, clientId(req), true)),
  unarchive: handle('Client reopened', (req, c) => Clients.setArchived(c, clientId(req), false)),
  optOpsManagers: handle('Ops Managers', (_req, c) => Clients.optionOpsManagers(c)),
  optTeams: handle('Teams', (req, c) => Clients.optionTeams(c, V.teamsOptionsQuery.parse(req.query).opsManagerId)),
  optSalesTeams: handle('Sales teams', (_req, c) => Clients.optionSalesTeams(c)),
  optPeople: handle('People', (req, c) => Clients.optionPeople(c, V.peopleOptionsQuery.parse(req.query))),

  getPeople: handle('People', (req, c) => People.getPeople(c, clientId(req))),
  putPeople: handle('People saved', (req, c) => People.putPeople(c, clientId(req), V.putPeopleBody.parse(req.body ?? {}))),
  getPanel: handle('People', (req, c) => Panel.getPanel(c, clientId(req))),
  panelOptions: handle('Options', (req, c) => Panel.panelOptions(c, clientId(req), V.panelOptionsQuery.parse(req.query))),
  putPanel: handle('Saved. Added people see the chat now; removed people no longer do.', (req, c) =>
    Panel.putPanel(c, clientId(req), V.putPanelBody.parse(req.body ?? {})),
  ),

  chats: handle('Chats', (req, c) => Chat.listChats(c, V.chatsQuery.parse(req.query))),
  header: handle('Chat', (req, c) => Chat.chatHeader(c, clientId(req))),
  messages: handle('Messages', (req, c) => Chat.listMessages(c, clientId(req), V.messagesQuery.parse(req.query))),
  send: sent((req, c) => Chat.sendMessage(c, clientId(req), V.sendBody.parse(req.body ?? {}))),
  sendTemplate: sent((req, c) => Chat.sendTemplate(c, clientId(req), V.templateSendBody.parse(req.body ?? {}))),
  retry: handle('Message queued again', (req, c) => {
    const p = V.messageIdParam.safeParse(req.params.messageId);
    if (!p.success) throw new AppError(404, 'Message not found');
    return Chat.retryMessage(c, p.data);
  }),
  read: handle('Marked as read', (req, c) => Chat.markRead(c, clientId(req), V.readBody.parse(req.body ?? {}).messageId)),
  presign: handle('Upload link', (req, c) => Chat.presignAttachment(c, clientId(req), V.presignBody.parse(req.body ?? {}))),
  templates: handle('Templates', (_req, c) => Chat.listTemplates(c)),
  limits: handle('Limits', async (_req, c) => Chat.getLimits(c)),

  access: paged('Access', (req, c) => Admin.listAccess(c, V.accessQuery.parse(req.query))),
  accessAll: handle('Access', (req, c) => Admin.listAccessAll(c, V.accessAllQuery.parse(req.query))),
  accessFilters: handle('Access filters', (req, c) => Admin.getAccessFilters(c, V.accessFiltersQuery.parse(req.query).tab)),
  putAccess: handle('Access saved', (req, c) => Admin.putAccess(c, V.putAccessBody.parse(req.body ?? {}).changes)),
  automation: handle('Automation', (_req, c) => Admin.getAutomation(c)),
  putAutomation: handle('Automation saved', (req, c) => Admin.putAutomation(c, V.putAutomationBody.parse(req.body ?? {}))),
  audit: paged('Audit log', (req, c) => Admin.listAudit(c, V.auditQuery.parse(req.query))),
};
