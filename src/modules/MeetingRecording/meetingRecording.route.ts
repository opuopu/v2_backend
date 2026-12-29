import { Request, Router } from 'express';
import AppError from '../../errors/AppError';
import { requireActor } from '../../middlewares/requireActor';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import {
  getMeetingSummary,
  getRecording,
  myMeetingTasks,
  recordingLinkSchema,
  setMeetingTaskDone,
  setRecordingLink,
  startMeetingSummary,
  taskDoneSchema,
} from './meetingRecording.service';

// T-316 / ADR 0063: meeting recordings and their action item tasks, mounted under /work. ADR 0092: a recording is a
// link the Sales team adds; the two upload routes stay only to answer 410.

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

const UPLOADS_GONE = 'Recordings are added as a link.';
for (const path of ['/meetings/:id/recording/upload-url', '/meetings/:id/recording']) {
  router.post(path, requireActor(), () => {
    throw new AppError(410, UPLOADS_GONE);
  });
}

router.put(
  '/meetings/:id/recording-link',
  requireActor(),
  catchAsync(async (req, res) => {
    const { actor, tree } = caller(req);
    const { link } = parse(recordingLinkSchema, req.body);
    ok(res, link.trim() ? 'Recording link saved' : 'Recording link removed', await setRecordingLink(actor, tree, String(req.params.id), link));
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

// ADR 0141: the meeting summary from the Zoom recording link (state + latest summary; queue a run).
router.get(
  '/meetings/:id/summary',
  requireActor(),
  catchAsync(async (req, res) => {
    const { actor, tree } = caller(req);
    ok(res, 'Meeting summary retrieved', await getMeetingSummary(actor, tree, String(req.params.id)));
  }),
);

router.post(
  '/meetings/:id/summary',
  requireActor(),
  catchAsync(async (req, res) => {
    const { actor, tree } = caller(req);
    ok(res, 'Meeting summary queued', await startMeetingSummary(actor, tree, String(req.params.id)));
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
