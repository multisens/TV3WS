import express, { Router } from 'express';
import controller from './controller';

// APIs for client identification and authorization (ABNT NBR 25608,
// C.6.1).
const router: Router = express.Router();

// C.6.1.2 Client authorization
router.get('/authorize', controller.GETAuthorize);

// C.6.1.3 Obtaining the access token
router.get('/token', controller.GETToken);

export default router;
