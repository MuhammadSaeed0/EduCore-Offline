import { LicenseProblem } from '../core/license';
import { formatDate, formatDateTime } from './format';

/** What to tell the customer when a code does not open the app on this device. */
export function licenseProblemText(problem: LicenseProblem): string {
  switch (problem.kind) {
    case 'invalid':
      return 'كود التفعيل غير صحيح. انسخه كاملًا كما وصلك وحاول مرة أخرى.';
    case 'device':
      return 'هذا الكود مخصص لجهاز آخر. أرسل رقم هذا الجهاز إلى البائع ليرسل لك كودًا خاصًا به.';
    case 'expired':
      return `انتهت مدة كود التفعيل يوم ${formatDate(problem.license.expires)}. بياناتك محفوظة على هذا الجهاز كما هي؛ أرسل رقم الجهاز إلى البائع ليرسل لك كودًا جديدًا.`;
    case 'clock':
      return `تاريخ هذا الجهاز أقدم من آخر مرة فُتح فيها البرنامج، يوم ${formatDateTime(problem.lastSeenUtc)}. اضبط التاريخ والوقت على الجهاز، ثم أعد تحميل الصفحة.`;
    case 'storage':
      return 'هذا الكود مخصص لجهاز واحد، وتعذر حفظ رقم الجهاز في هذا المتصفح. افتح البرنامج في أحدث إصدار من Google Chrome أو Microsoft Edge، وليس في نافذة التصفح المتخفي.';
  }
}
