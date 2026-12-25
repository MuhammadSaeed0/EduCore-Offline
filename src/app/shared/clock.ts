import { Injectable } from '@angular/core';
import { DayOfWeek } from '../core/api/models';

/** Today's date on this device. A service so tests can fix the day. */
@Injectable({ providedIn: 'root' })
export class Clock {
  /** Today as "yyyy-MM-dd" (local time). */
  today(): string {
    const now = new Date();
    return isoDate(now.getFullYear(), now.getMonth() + 1, now.getDate());
  }

  /** Milliseconds since 1970 on this device's clock. */
  now(): number {
    return Date.now();
  }
}

function isoDate(year: number, month: number, day: number): string {
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/** True for a real calendar date written as "yyyy-MM-dd". */
export function isIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/** "2026-12-31" + 1 → "2027-01-01". */
export function addDays(value: string, days: number): string {
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day + days));
  return isoDate(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate());
}

/** Whole days from one "yyyy-MM-dd" date to another: "2026-12-25" → "2027-01-01" is 7. */
export function daysBetween(from: string, to: string): number {
  const utc = (value: string) => {
    const [year, month, day] = value.split('-').map(Number);
    return Date.UTC(year, month - 1, day);
  };
  return Math.round((utc(to) - utc(from)) / 86_400_000);
}

/** Day of the week of a "yyyy-MM-dd" date; 0 = Sunday, as in group schedules. */
export function weekdayOf(value: string): DayOfWeek {
  const [year, month, day] = value.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay() as DayOfWeek;
}

/** "2026-12" → "2027-01". */
export function nextMonth(month: string): string {
  const [year, m] = month.split('-').map(Number);
  return m === 12 ? `${year + 1}-01` : `${year}-${String(m + 1).padStart(2, '0')}`;
}
