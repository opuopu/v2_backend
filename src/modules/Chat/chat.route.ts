import { Router } from 'express';
import { requireActor } from '../../middlewares/requireActor';
import { MessageController } from '../Message/message.controller';
import { ChatController } from './chat.controller';

const router = Router();

router.get('/token', requireActor(), ChatController.token);
router.get('/unread', requireActor(), MessageController.unread);
router.get('/search', requireActor(), MessageController.search);

export const ChatRoutes = router;
