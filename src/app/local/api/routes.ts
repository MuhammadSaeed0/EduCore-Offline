import { attendanceRoutes } from './attendance';
import { authRoutes } from './auth';
import { backupRoutes } from './backup';
import { catalogRoutes } from './catalog';
import { centreRoutes } from './centre';
import { featureRoutes } from './features';
import { groupRoutes } from './groups';
import { Router } from './router';
import { studentRoutes } from './students';

/** Every route of the local API. */
export function buildRouter(): Router {
  const router = new Router();
  authRoutes(router);
  centreRoutes(router);
  featureRoutes(router);
  catalogRoutes(router);
  studentRoutes(router);
  groupRoutes(router);
  attendanceRoutes(router);
  backupRoutes(router);
  return router;
}
