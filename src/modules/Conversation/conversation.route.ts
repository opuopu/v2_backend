import { Router } from 'express';
import { requireActor } from '../../middlewares/requireActor';
import { ConversationController as C } from './conversation.controller';

const router = Router();

router.post('/', requireActor(), C.createGroup);
router.post('/direct', requireActor(), C.createDirect);
router.get('/', requireActor(), C.list);
router.get('/project/:projectId', requireActor(), C.byProject);
router.get('/:id', requireActor(), C.getOne);
router.patch('/:id', requireActor(), C.update);
router.get('/:id/addable', requireActor(), C.addable);
router.post('/:id/members', requireActor(), C.addMembers);
router.delete('/:id/members/:userId', requireActor(), C.removeMember);
router.patch('/:id/members/:userId', requireActor(), C.promote);
router.post('/:id/members/:userId/demote', requireActor(), C.demote);
router.post('/:id/leave', requireActor(), C.leave);
router.post('/:id/transfer-owner', requireActor(), C.transferOwner);
router.put('/:id/pin', requireActor(), C.pin);
router.delete('/:id/pin', requireActor(), C.unpin);
router.put('/:id/mute', requireActor(), C.mute);

export const ConversationRoutes = router;
