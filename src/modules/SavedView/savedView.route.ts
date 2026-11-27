import { Router } from 'express';
import { requireActor } from '../../middlewares/requireActor';
import { SavedViewController } from './savedView.controller';

const router = Router();

router.get('/', requireActor(), SavedViewController.list);
router.post('/', requireActor(), SavedViewController.create);
router.patch('/:id', requireActor(), SavedViewController.update);
router.delete('/:id', requireActor(), SavedViewController.remove);

export const SavedViewRoutes = router;
