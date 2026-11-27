import express, { Router } from 'express';
import currentService from './current-service';

// DTV context access APIs (ABNT NBR 25608, C.6.3): obtaining the current
// DTV service (C.6.3.1).
const router: Router = express.Router();

router.use('/', currentService);

export default router;
