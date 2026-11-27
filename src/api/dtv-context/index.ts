import express, { Router } from 'express';
import currentService from './current-service';

// tv3ws-dtv-context (C.6.3): tv3ws-current-service (C.6.3.1).
const router: Router = express.Router();

router.use('/', currentService);

export default router;
