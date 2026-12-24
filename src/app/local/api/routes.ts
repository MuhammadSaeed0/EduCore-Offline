import { attendanceRoutes } from './attendance';
import { authRoutes } from './auth';
import { backupRoutes } from './backup';
import { billingRoutes } from './billing';
import { catalogRoutes } from './catalog';
import { examRoutes } from './exams';
import { expenseRoutes } from './expenses';
import { centreRoutes } from './centre';
import { featureRoutes } from './features';
import { groupRoutes } from './groups';
import { payrollRoutes } from './payroll';
import { reportRoutes } from './reports';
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
  billingRoutes(router);
  reportRoutes(router);
  examRoutes(router);
  expenseRoutes(router);
  payrollRoutes(router);
  backupRoutes(router);
  return router;
}
