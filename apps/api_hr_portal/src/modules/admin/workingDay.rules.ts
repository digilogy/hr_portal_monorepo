import dayjs from "dayjs";
import { isWeeklyOffDay, normalizeWeeklyOff, parseDayTiming, parseWeeklyOff, DEFAULT_WEEKLY_OFF } from "./shiftRules";

/**
 * Working Day entries turn off days (weekly off or public holiday) into working days for a group
 * of employees. The rules here are pure: who an entry applies to, and what timing they get.
 */

export interface WorkingDayEntry {
  id: number;
  reason: string;
  dates: string[];
  scope: "department" | "weeklyOff";
  allDepartments: boolean;
  departments: string[];
  weeklyOffGroups: string[];
  timingMode: "custom" | "saturday" | "weekday";
  customTiming?: string | null;
}

/** What one employee needs to know about a working day entry. Stored on the profile. */
export interface EmployeeWorkingDay {
  date: string; // YYYY-MM-DD
  timing: string; // "HH:MM - HH:MM", or "" when the employee has no shift timing
  hours: number;
  reason: string;
}

export interface WorkingDayEmployee {
  department?: string | null;
  weeklyOff?: string | null;
  allowedTimings?: string | null;
  preferredTiming?: string | null;
  halfDay?: string | null;
}

const FALLBACK_HOURS = 8.5;

function deptKey(value: string | null | undefined): string {
  return (value ?? "").trim().replace(/\s+/g, " ").toLowerCase();
}

/** Weekly off as saved on the employee, in canonical form, Sunday when empty. */
export function canonicalWeeklyOff(value: string | null | undefined): string {
  return normalizeWeeklyOff(value) ?? DEFAULT_WEEKLY_OFF;
}

/** True when the entry's department or weekly off selection includes the employee. */
export function entryAppliesTo(entry: WorkingDayEntry, employee: WorkingDayEmployee): boolean {
  if (entry.scope === "weeklyOff") {
    const own = canonicalWeeklyOff(employee.weeklyOff);
    return entry.weeklyOffGroups.some((g) => canonicalWeeklyOff(g) === own);
  }
  if (entry.allDepartments) return true;
  const own = deptKey(employee.department);
  return own !== "" && entry.departments.some((d) => deptKey(d) === own);
}

/** "09:00 - 18:00" -> 9. Null when it isn't a time range. */
export function rangeHours(range: string | null | undefined): number | null {
  const match = (range ?? "").match(/^\s*(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})\s*$/);
  if (!match) return null;
  const start = Number(match[1]) * 60 + Number(match[2]);
  const end = Number(match[3]) * 60 + Number(match[4]);
  return end > start ? (end - start) / 60 : null;
}

/** The employee's usual full-day timing: their preferred option if valid, else the first allowed one. */
export function regularTiming(employee: WorkingDayEmployee): string {
  const options = (employee.allowedTimings ?? "").split(/[\n,]+/).map((o) => o.trim()).filter(Boolean);
  if (employee.preferredTiming && options.includes(employee.preferredTiming.trim())) {
    return employee.preferredTiming.trim();
  }
  return options[0] ?? "";
}

/** Timing the employee works on the entry's dates. */
export function timingFor(entry: WorkingDayEntry, employee: WorkingDayEmployee): string {
  if (entry.timingMode === "custom") return entry.customTiming ?? "";
  if (entry.timingMode === "saturday") {
    // Their working-Saturday timing: the Half Day timing when it covers Saturday, else their usual timing.
    const half = parseDayTiming(employee.halfDay);
    if (half && half.days.includes(6)) return `${half.start} - ${half.end}`;
  }
  return regularTiming(employee);
}

/**
 * The entry's dates that matter for one employee: only dates where they are off (weekly off or a
 * compulsory holiday). Someone who already works that day keeps their normal day and timing.
 * When two entries list the same date, the newest (highest id) wins.
 */
export function buildEmployeeWorkingDays(
  entries: WorkingDayEntry[],
  employee: WorkingDayEmployee,
  holidays: Array<{ startDate: string | Date; endDate: string | Date; isOptional?: boolean }>,
): EmployeeWorkingDay[] {
  const offRule = parseWeeklyOff(employee.weeklyOff);
  const compulsory = holidays
    .filter((h) => !h.isOptional)
    .map((h) => ({ start: dayjs(h.startDate).format("YYYY-MM-DD"), end: dayjs(h.endDate).format("YYYY-MM-DD") }));

  const isOff = (date: string): boolean => {
    const d = dayjs(date);
    if (isWeeklyOffDay(offRule, d.day(), d.date())) return true;
    return compulsory.some((h) => date >= h.start && date <= h.end);
  };

  const byDate = new Map<string, EmployeeWorkingDay>();
  for (const entry of [...entries].sort((a, b) => a.id - b.id)) {
    if (!entryAppliesTo(entry, employee)) continue;
    const timing = timingFor(entry, employee);
    const hours = rangeHours(timing) ?? FALLBACK_HOURS;
    for (const date of entry.dates) {
      if (isOff(date)) byDate.set(date, { date, timing, hours, reason: entry.reason });
    }
  }
  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
}
