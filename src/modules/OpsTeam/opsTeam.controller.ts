import type { Request } from 'express';
import { z } from 'zod';
import AppError from '../../errors/AppError';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { listBackups, listOffToday, myBackupToday, removeBackup, saveBackup, setOffToday } from './opsTeam.service';

const uuid = z.string().uuid();
const idOf = (raw: unknown, message: string): string => {
  const r = uuid.safeParse(raw);
  if (!r.success) throw new AppError(404, message);
  return r.data;
};
const caller = (req: Request) => {
  if (!req.actor || !req.orgTree) throw new AppError(401, 'You are not logged in');
  return { actor: req.actor, tree: req.orgTree };
};
const team = (req: Request) => idOf(req.params.teamId, 'Team not found');

export const OpsTeamController = {
  myBackup: catchAsync(async (req: Request, res) => {
    const { actor } = caller(req);
    sendResponse(res, { statusCode: 200, success: true, message: 'Backup today', data: await myBackupToday(actor) });
  }),
  listBackups: catchAsync(async (req: Request, res) => {
    const { actor, tree } = caller(req);
    sendResponse(res, { statusCode: 200, success: true, message: 'Backups', data: await listBackups(actor, tree, team(req)) });
  }),
  saveBackup: catchAsync(async (req: Request, res) => {
    const { actor, tree } = caller(req);
    const data = await saveBackup(actor, tree, team(req), req.body);
    sendResponse(res, { statusCode: 201, success: true, message: data.message, data });
  }),
  removeBackup: catchAsync(async (req: Request, res) => {
    const { actor, tree } = caller(req);
    const data = await removeBackup(actor, tree, team(req), idOf(req.params.id, 'Backup not found'));
    sendResponse(res, { statusCode: 200, success: true, message: data.message, data });
  }),
  listOffToday: catchAsync(async (req: Request, res) => {
    const { actor, tree } = caller(req);
    sendResponse(res, { statusCode: 200, success: true, message: 'Off today', data: await listOffToday(actor, tree, team(req)) });
  }),
  setOffToday: catchAsync(async (req: Request, res) => {
    const { actor, tree } = caller(req);
    const data = await setOffToday(actor, tree, team(req), idOf(req.params.userId, 'User not found'), req.body);
    sendResponse(res, { statusCode: 200, success: true, message: data.message, data });
  }),
};
