import express, { Router } from 'express';
import controller from './controller';

// TV 3.0 Users APIs (ABNT NBR 25608, C.6.14). mergeParams makes the
// :serviceContextId of the parent router visible here.
const router: Router = express.Router({ mergeParams: true });

// C.6.14.1 Obtaining a list of user ids
router.post('/', controller.POSTUserList);

// C.6.14.3 Obtaining the current user
router.get('/current-user', controller.GETCurrentUser);

// C.6.14.4 Changing the current user
router.post('/current-user', controller.POSTCurrentUser);

// C.6.14.6 Obtaining a user file content
router.get('/files', controller.GETUserFile);

// C.6.14.5 Writing a user attribute value
router.post('/:userid', controller.POSTUserAttributes);

// C.6.14.2 Obtaining a set of user attributes
router.get('/:userid', controller.GETUserAttribute);

export default router;
