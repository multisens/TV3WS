import express, { Router } from 'express';
import appFiles from './app-files';

// APIs for communicating with the TV 3.0 AoP (ABNT NBR 25608, C.6.4):
// accessing files of a Broadcaster Application (C.6.4.7).
const router: Router = express.Router();

router.use('/current-service/apps', appFiles);

export default router;
