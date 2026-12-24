import { authRoutes } from './auth';
import { backupRoutes } from './backup';
import { centreRoutes } from './centre';
import { featureRoutes } from './features';
import { Router } from './router';

/** Every route of the local API. */
export function buildRouter(): Router {
  const router = new Router();
  authRoutes(router);
  centreRoutes(router);
  featureRoutes(router);
  backupRoutes(router);
  return router;
}
