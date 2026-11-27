import express, { Router } from 'express';
import appFiles from './app-files';

// tv3ws-aop-communication (C.6.4): tv3ws-current-service-app-files
// (C.6.4.7).
const router: Router = express.Router();

router.use('/current-service/apps', appFiles);

export default router;
