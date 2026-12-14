import { DateTime } from "luxon";

// Months are "YYYY-MM" in the business timezone. Period ranges are half-open:
// [start, end). Clover timestamps are instants, so month membership must be
// decided in the merchant's timezone, never UTC.

const MONTH_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;
const CIVIL_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function isValidTimezone(tz: string): boolean {
  return DateTime.local().setZone(tz).isValid;
}

function assertZone(tz: string): void {
  if (!isValidTimezone(tz)) throw new Error(`Invalid timezone: ${tz}`);
}

function parseMonth(month: string, tz: string): DateTime {
  const m = MONTH_RE.exec(month);
  if (!m) throw new Error(`Invalid month: ${month}`);
  assertZone(tz);
  return DateTime.fromObject({ year: Number(m[1]), month: Number(m[2]), day: 1 }, { zone: tz });
}

/** Start (inclusive) and end (exclusive) instants of a month in `tz`. */
export function monthBounds(month: string, tz: string): { start: Date; end: Date } {
  const start = parseMonth(month, tz);
  return { start: start.toJSDate(), end: start.plus({ months: 1 }).toJSDate() };
}

/** Which "YYYY-MM" an instant falls in, in `tz`. */
export function monthOfInstant(instant: Date, tz: string): string {
  assertZone(tz);
  return DateTime.fromJSDate(instant, { zone: tz }).toFormat("yyyy-MM");
}

/** Month of a civil date string such as Plaid's "2026-09-30" (no timezone shift applies). */
export function monthOfCivilDate(date: string): string {
  if (!CIVIL_DATE_RE.test(date)) throw new Error(`Invalid date: ${date}`);
  return date.slice(0, 7);
}

/** The calendar month before the one containing `now` in `tz`. */
export function previousMonth(now: Date, tz: string): string {
  assertZone(tz);
  return DateTime.fromJSDate(now, { zone: tz }).startOf("month").minus({ months: 1 }).toFormat("yyyy-MM");
}

export function currentMonth(now: Date, tz: string): string {
  return monthOfInstant(now, tz);
}

export function addMonths(month: string, delta: number): string {
  return parseMonth(month, "UTC").plus({ months: delta }).toFormat("yyyy-MM");
}

/** Civil-date bounds [first day, first day of next month) as "YYYY-MM-DD", for matching Plaid dates. */
export function monthCivilBounds(month: string): { startDate: string; endDate: string } {
  const start = parseMonth(month, "UTC");
  return { startDate: start.toFormat("yyyy-MM-dd"), endDate: start.plus({ months: 1 }).toFormat("yyyy-MM-dd") };
}

/** Months (YYYY-MM) of a calendar year, for year-end rollups. */
export function monthsOfYear(year: number): string[] {
  return Array.from({ length: 12 }, (_, i) => `${year}-${String(i + 1).padStart(2, "0")}`);
}

/** Clover timestamps are epoch milliseconds (verified against live data in the probe step). */
export function fromEpochMs(ms: number): Date {
  return new Date(ms);
}

/** Years that can be picked, newest first: from the first one with data (`earliest`, "YYYY-MM") through the year of `cur`. */
export function yearList(earliest: string | null, cur: string): string[] {
  const last = Number(cur.slice(0, 4));
  // 2000: a stray date in the data must not produce a list of centuries
  const first = Math.max(2000, Math.min(last, Number((earliest ?? cur).slice(0, 4))));
  return Array.from({ length: last - first + 1 }, (_, i) => String(last - i));
}

/** The asked-for year when it is one of `years`, else the newest. */
export const pickYear = (asked: string | undefined, years: readonly string[]): string => (asked && years.includes(asked) ? asked : years[0]);

/** A year's months that have started by `cur`, newest first: all twelve for a past year. */
export function monthsStarted(year: string, cur: string): string[] {
  return monthsOfYear(Number(year)).filter((m) => m <= cur).reverse();
}
