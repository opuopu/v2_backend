import { Router } from 'express';
import { requireActor } from '../../middlewares/requireActor';
import { MessageController } from '../Message/message.controller';
import { ChatController } from './chat.controller';

const router = Router();

router.get('/token', requireActor(), ChatController.token);
router.post('/seen', requireActor(), ChatController.seen);
router.get('/unread', requireActor(), MessageController.unread);
router.get('/search', requireActor(), MessageController.search);
router.get('/starred', requireActor(), MessageController.starred);

export const ChatRoutes = router;

// ADR 0052: with chat off only the live-connection token stays; My Work, the bell and badges use it.
const tokenOnly = Router();
tokenOnly.get('/token', requireActor(), ChatController.token);
export const ChatTokenRoutes = tokenOnly;
