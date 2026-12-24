/** What an employee may do on top of reading the lists; managers have every permission. */
export const StaffRights = {
  none: 0,
  recordPayments: 1 << 0,
  voidReceipts: 1 << 1,
  discounts: 1 << 2,
  attendance: 1 << 3,
  exams: 1 << 4,
  students: 1 << 5,
  groups: 1 << 6,
  expenses: 1 << 7,
  financeReports: 1 << 8,
  auditLog: 1 << 9,
} as const;

export interface PermissionInfo {
  value: number;
  key: string;
  name: string;
}

/** In the order the staff page lists them. */
export const permissionList: readonly PermissionInfo[] = [
  { value: StaffRights.recordPayments, key: 'payments', name: 'تسجيل الدفع' },
  { value: StaffRights.voidReceipts, key: 'void_receipts', name: 'إلغاء إيصال' },
  { value: StaffRights.discounts, key: 'discounts', name: 'الخصومات' },
  { value: StaffRights.attendance, key: 'attendance', name: 'الحضور' },
  { value: StaffRights.exams, key: 'exams', name: 'الامتحانات والدرجات' },
  { value: StaffRights.students, key: 'students', name: 'الطلاب: إضافة وتعديل' },
  { value: StaffRights.groups, key: 'groups', name: 'المجموعات' },
  { value: StaffRights.expenses, key: 'expenses', name: 'المصروفات' },
  { value: StaffRights.financeReports, key: 'finance_reports', name: 'التقارير المالية' },
  { value: StaffRights.auditLog, key: 'audit_log', name: 'سجل العمليات' },
];

export const everything = permissionList.reduce((all, p) => all | p.value, 0);

/** What a new employee gets: the front desk. */
export const frontDesk =
  StaffRights.recordPayments | StaffRights.attendance | StaffRights.exams | StaffRights.students;

export function permissionInfo(value: number): PermissionInfo {
  const info = permissionList.find((p) => p.value === value);
  if (!info) {
    throw new Error(`Unknown permission ${value}`);
  }
  return info;
}

/** The keys of the permissions in `mask`, in list order. */
export function permissionKeys(mask: number): string[] {
  return permissionList.filter((p) => (mask & p.value) === p.value).map((p) => p.key);
}

export function permissionFromKey(key: unknown): number | null {
  return permissionList.find((p) => p.key === key)?.value ?? null;
}

/** The message a refused request carries. */
export function refusal(value: number): string {
  return `حسابك ليس له صلاحية «${permissionInfo(value).name}». يستطيع مدير السنتر إضافتها لك من صفحة الحسابات.`;
}
