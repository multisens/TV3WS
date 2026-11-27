import express, { Router, Request, Response, NextFunction } from 'express';
import { returnError } from '../util';
import remoteDevApi from './api/remotedevice';
import notificationsApi from './api/notifications';

const router: Router = express.Router();

// Sets the Content-Type and the API-Version of every response.
router.use((req: Request, res: Response, next: NextFunction) => {
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('API-Version', '100.0');
    next();
});
router.use(express.json());

// Routes of the APIs of version 100.0.
router.use('/tv3/remote-device', remoteDevApi);
router.use('/tv3/notifications', notificationsApi);

// Responds error 100 with the path as sent by the client, without the
// version prefix.
router.use((req: Request, res: Response) => {
    returnError(res, 100, `${req.method} ${req.url}`);
});

export default router;
