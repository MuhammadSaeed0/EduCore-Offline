import { attendanceRoutes } from './attendance';
import { auditRoutes } from './audit';
import { authRoutes } from './auth';
import { backupRoutes } from './backup';
import { billingRoutes } from './billing';
import { brandingRoutes } from './branding';
import { catalogRoutes } from './catalog';
import { examRoutes } from './exams';
import { expenseRoutes } from './expenses';
import { centreRoutes } from './centre';
import { featureRoutes } from './features';
import { groupRoutes } from './groups';
import { payrollRoutes } from './payroll';
import { reminderRoutes } from './reminders';
import { reportRoutes } from './reports';
import { staffRoutes, teacherAccountRoutes } from './staff';
import { Router } from './router';
import { siblingDiscountRoutes } from './sibling-discount';
import { studentImportRoutes } from './student-import';
import { studentRoutes } from './students';
import { teacherPortalRoutes } from './teacher-portal';

/** Every route of the local API. */
export function buildRouter(): Router {
  const router = new Router();
  authRoutes(router);
  centreRoutes(router);
  brandingRoutes(router);
  featureRoutes(router);
  catalogRoutes(router);
  studentImportRoutes(router);
  studentRoutes(router);
  groupRoutes(router);
  attendanceRoutes(router);
  siblingDiscountRoutes(router);
  billingRoutes(router);
  reportRoutes(router);
  reminderRoutes(router);
  examRoutes(router);
  expenseRoutes(router);
  payrollRoutes(router);
  staffRoutes(router);
  teacherAccountRoutes(router);
  teacherPortalRoutes(router);
  auditRoutes(router);
  backupRoutes(router);
  return router;
}
