import { Router } from 'express';
import { requireActor } from '../../middlewares/requireActor';
import { TeamAliasController } from './teamAlias.controller';

const router = Router();

router.get('/', requireActor(), TeamAliasController.list);
router.post('/', requireActor(), TeamAliasController.create);
router.patch('/:id', requireActor(), TeamAliasController.update);
router.delete('/:id', requireActor(), TeamAliasController.remove);

export const TeamAliasRoutes = router;
