import { Router } from 'express';
import { requireActor } from '../../middlewares/requireActor';
import { FileController } from './file.controller';

const router = Router();

router.post('/upload-url', requireActor(), FileController.uploadUrl);
router.get('/download-url', requireActor(), FileController.downloadUrl);

export const FileRoutes = router;
