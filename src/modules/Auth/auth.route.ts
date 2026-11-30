import { Router } from 'express';
import { requireActor } from '../../middlewares/requireActor';
import { AuthController } from './auth.controller';

const router = Router();

router.post('/login', AuthController.login);
router.post('/refresh', AuthController.refresh);
router.post('/logout', AuthController.logout);
// ADR 0036: /me answers while a temporary password must still be replaced; every other route refuses.
router.get('/me', requireActor({ allowMustChangePassword: true }), AuthController.me);
router.get('/me/access', requireActor(), AuthController.access);
router.post('/password-reset/request', AuthController.requestPasswordReset);
router.post('/password-reset/confirm', AuthController.confirmPasswordReset);
// Session routes check the access token in the service, so a Viewer can manage their own account.
router.post('/password/change', AuthController.changePassword);
router.post('/password/first', AuthController.firstPassword);
router.post('/email-change/request', AuthController.requestEmailChange);
router.post('/email-change/confirm', AuthController.confirmEmailChange);

export const AuthRoutes = router;
