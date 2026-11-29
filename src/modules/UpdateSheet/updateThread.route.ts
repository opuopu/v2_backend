import { Router } from 'express';
import { requireActor } from '../../middlewares/requireActor';
import { UpdateThreadController as C } from './updateThread.controller';

// ADR 0026: My Work queue and the moves of a two-way update. Creating one stays at POST /update-sheet.
const router = Router();

router.get('/inbox', requireActor(), C.inbox);
// ADR 0031: client meetings on a thread.
router.get('/meetings', requireActor(), C.listMeetings);
router.post('/:id/meetings', requireActor(), C.scheduleMeeting);
router.patch('/:id/meetings/:meetingId', requireActor(), C.changeMeeting);
router.post('/:id/answer', requireActor(), C.answer);
router.post('/:id/sent', requireActor(), C.sent);
router.post('/:id/needs-change', requireActor(), C.needsChange);
router.post('/:id/cancel', requireActor(), C.cancel);
router.post('/:id/undo', requireActor(), C.undo);
// ADR 0031: where the discussion is (the order's project group or the update), and the My Work reply box.
router.get('/:id/group', requireActor(), C.group);
router.post('/:id/reply', requireActor(), C.reply);

export const UpdateThreadRoutes = router;
