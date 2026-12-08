import { Request, Router } from 'express';
import AppError from '../../errors/AppError';
import { requireActor } from '../../middlewares/requireActor';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import {
  attachRecording,
  attachSchema,
  createRecordingUpload,
  getRecording,
  myMeetingTasks,
  setMeetingTaskDone,
  taskDoneSchema,
  uploadUrlSchema,
} from './meetingRecording.service';

// T-316 / ADR 0063: meeting recordings and their action item tasks, mounted under /work.

const caller = (req: Request) => {
  if (!req.actor || !req.orgTree) throw new AppError(401, 'You are not logged in');
  return { actor: req.actor, tree: req.orgTree };
};

const parse = <T>(schema: { safeParse: (v: unknown) => { success: true; data: T } | { success: false } }, body: unknown): T => {
  const r = schema.safeParse(body);
  if (!r.success) throw new AppError(400, 'This request is not valid.');
  return r.data;
};

type Res = Parameters<Parameters<typeof catchAsync>[0]>[1];
const ok = (res: Res, message: string, data: unknown) => sendResponse(res, { statusCode: 200, success: true, message, data });

const router = Router();

router.post(
  '/meetings/:id/recording/upload-url',
  requireActor(),
  catchAsync(async (req, res) => {
    const { actor, tree } = caller(req);
    ok(res, 'Upload URL created', await createRecordingUpload(actor, tree, String(req.params.id), parse(uploadUrlSchema, req.body)));
  }),
);

router.post(
  '/meetings/:id/recording',
  requireActor(),
  catchAsync(async (req, res) => {
    const { actor, tree } = caller(req);
    ok(res, 'Recording saved', await attachRecording(actor, tree, String(req.params.id), parse(attachSchema, req.body)));
  }),
);

router.get(
  '/meetings/:id/recording',
  requireActor(),
  catchAsync(async (req, res) => {
    const { actor, tree } = caller(req);
    ok(res, 'Recording retrieved', await getRecording(actor, tree, String(req.params.id)));
  }),
);

router.get(
  '/meeting-tasks',
  requireActor(),
  catchAsync(async (req, res) => {
    const { actor, tree } = caller(req);
    ok(res, 'Meeting tasks retrieved', await myMeetingTasks(actor, tree));
  }),
);

router.patch(
  '/meeting-tasks/:id',
  requireActor(),
  catchAsync(async (req, res) => {
    const { actor } = caller(req);
    ok(res, 'Task updated', await setMeetingTaskDone(actor, String(req.params.id), parse(taskDoneSchema, req.body).done));
  }),
);

export const MeetingRecordingRoutes = router;
