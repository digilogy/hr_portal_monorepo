import { Timesheet, TimesheetSlot } from "@hr-portal/database";
import { validateTimesheetSlots } from "./timesheetSlots";
import { buildSlotGrid, getEffectiveTiming } from "./slotAlignment";
import { timesheetRepository, TimesheetHistoryOptions } from "./timesheet.repository";
import { ProfileService, EmployeeProfile } from "../profile/profile.service";
import { RedisService } from "@hr-portal/auth";
import { DEFAULT_WEEKLY_OFF } from "../admin/shiftRules";

function calculateSlotHours(timeSlot: string): number {
  const parts = timeSlot.split(" - ");
  if (parts.length !== 2) return 0;

  const parseMinutes = (timeStr: string): number | null => {
    const trimmed = timeStr.trim();
    if (!trimmed) return null;

    const tokens = trimmed.split(" ").filter(Boolean);
    const timePart = tokens[0];
    const period = tokens.length === 2 ? tokens[1].toUpperCase() : null;
    const [hStr, mStr] = timePart.split(":");
    if (!hStr || !mStr) return null;

    const hour = Number(hStr);
    const minute = Number(mStr);
    if (Number.isNaN(hour) || Number.isNaN(minute) || minute < 0 || minute > 59) {
      return null;
    }

    let normalizedHour = hour;
    if (period) {
      if (period !== "AM" && period !== "PM") return null;
      if (normalizedHour < 1 || normalizedHour > 12) return null;
      if (period === "PM" && normalizedHour !== 12) normalizedHour += 12;
      if (period === "AM" && normalizedHour === 12) normalizedHour = 0;
    } else {
      if (normalizedHour < 0 || normalizedHour > 23) return null;
    }

    return normalizedHour * 60 + minute;
  };

  const start = parseMinutes(parts[0]);
  const end = parseMinutes(parts[1]);
  if (start === null || end === null || end <= start) return 0;

  return (end - start) / 60;
}

export function calculateTotalHours(slots: TimesheetSlot[]): number {
  const total = slots
    .filter((slot) => {
      if (!slot.timeSlot || !slot.timeSlot.trim()) return false;
      return !!(
        slot.task?.trim() ||
        slot.title?.trim() ||
        (slot.taskType && slot.taskType !== "Custom")
      );
    })
    .reduce((sum, slot) => sum + calculateSlotHours(slot.timeSlot), 0);
  return parseFloat(total.toFixed(4));
}


export class TimesheetService {
  static isNonWorkingDay(dateStr: string, profile: EmployeeProfile): boolean {
    const [year, month, day] = dateStr.split("-").map(Number);
    const date = new Date(year, month - 1, day);
    const dayOfWeek = date.getDay(); // 0 (Sun) to 6 (Sat)

    // A Working Day entry turns an off day into a working day, over weekly off and holidays.
    if (profile.workingDays?.some((w) => w.date === dateStr)) return false;

    // No weekly off means Sunday, as on the timesheet page, dashboard and reports.
    const weeklyOff = profile.weeklyOff || DEFAULT_WEEKLY_OFF;
    const offDaysMap: Record<string, number> = {
      sun: 0, sunday: 0, mon: 1, monday: 1, tue: 2, tuesday: 2,
      wed: 3, wednesday: 3, thu: 4, thursday: 4, fri: 5, friday: 5, sat: 6, saturday: 6,
    };

    const offDays = weeklyOff.split(",").map(d => d.trim().toLowerCase());
    for (const off of offDays) {
      if (offDaysMap[off] === dayOfWeek) {
        return true;
      }

      const nthMatch = off.match(/^(first|second|third|fourth|fifth|1st|2nd|3rd|4th|5th)\s+(.+)$/);
      if (nthMatch) {
        const nthMap: Record<string, number> = {
          first: 1, '1st': 1,
          second: 2, '2nd': 2,
          third: 3, '3rd': 3,
          fourth: 4, '4th': 4,
          fifth: 5, '5th': 5
        };
        const n = nthMap[nthMatch[1]];
        const targetDay = offDaysMap[nthMatch[2]];
        if (n && targetDay !== undefined) {
          const dateNum = date.getDate();
          const currentNth = Math.ceil(dateNum / 7);
          if (dayOfWeek === targetDay && currentNth === n) {
            return true;
          }
        }
      }
    }

    if (profile.upcomingHolidays && profile.upcomingHolidays.length > 0) {
      const holiday = profile.upcomingHolidays.find((h: any) => {
        if (h.isOptional) return false;

        // Convert Date objects to YYYY-MM-DD strings for comparison
        const formatYMD = (d: Date | string) => {
          const dt = new Date(d);
          return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
        };

        const start = formatYMD(h.startDate);
        const end = formatYMD(h.endDate);
        return dateStr >= start && dateStr <= end;
      });
      if (holiday) {
        return true;
      }
    }

    return false;
  }

  /**
   * Slots must come from a grid the timesheet page can show this user on this date: one of their
   * allowed timings (with half day applied) or the date's Working Day timing. Time slots already
   * saved on the day stay valid, so older entries can still be edited.
   */
  static validateSlotsAgainstShift(
    date: string,
    slots: TimesheetSlot[],
    profile: EmployeeProfile | null,
    savedSlots: TimesheetSlot[] = [],
  ): void {
    const options = (profile?.allowedTimings ?? "")
      .split(/[\n,]+/)
      .map((option) => option.trim())
      .filter(Boolean);
    const override = profile?.workingDays?.find((w) => w.date === date);
    const timings = override?.timing
      ? [override.timing]
      : (options.length > 0 ? options : [""]).map((option) =>
          getEffectiveTiming(date, profile?.halfDay, option),
        );

    const saved = new Set(savedSlots.map((slot) => String(slot?.timeSlot ?? "").trim()));
    const submitted = slots
      .map((slot) => slot.timeSlot.trim())
      .filter((timeSlot) => !saved.has(timeSlot));

    const fits = timings.some((timing) => {
      const grid = new Set(buildSlotGrid(timing));
      return submitted.every((timeSlot) => grid.has(timeSlot));
    });
    if (!fits) {
      throw new Error("Time slots do not match your shift timing. Please refresh the page and try again.");
    }
  }

  static async saveDay(
    userId: number,
    date: string,
    slots: TimesheetSlot[],
  ): Promise<Timesheet> {
    const user = await timesheetRepository.findUserById(userId);
    if (!user) throw new Error("User not found");

    const [year, month, day] = date.split("-").map(Number);
    const inputDate = new Date(year, month - 1, day);
    const today = new Date();
    today.setHours(0, 0, 0, 0); // Normalize to start of day
    if (inputDate > today) {
      throw new Error("Cannot save timesheets for future dates");
    }

    // Block non-working days
    const profile = await ProfileService.getProfileByEmail(user.email);
    if (profile && this.isNonWorkingDay(date, profile)) {
      throw new Error("Cannot log time on a non-working day (weekend or public holiday).");
    }

    validateTimesheetSlots(slots);

    const existing = await timesheetRepository.findForUpdate(userId, date);
    this.validateSlotsAgainstShift(date, slots, profile, existing?.slots);

    const totalHours = calculateTotalHours(slots);

    let savedEntry: Timesheet;
    if (existing) {
      if (existing.status === "approved") {
        throw new Error("Cannot edit an approved timesheet");
      }
      existing.slots = slots;
      existing.totalHours = totalHours;
      existing.status = "saved";
      savedEntry = await timesheetRepository.save(existing);
    } else {
      const entry = timesheetRepository.create({
        user,
        date,
        slots,
        totalHours,
        status: "saved",
      });
      savedEntry = await timesheetRepository.save(entry);
    }

    await this.invalidateHistoryCache(userId);
    return savedEntry;
  }

  static async invalidateHistoryCache(userId: number): Promise<void> {
    const cachePrefix = `timesheet_history_v2:${userId}`;
    for (const key of this.historyPromiseCache.keys()) {
      if (key.startsWith(cachePrefix)) {
        this.historyPromiseCache.delete(key);
      }
    }
    
    // Instead of using deletePattern (which fails on Redis Clusters due to SCAN restrictions),
    // we use a cache versioning strategy. Bumping the version instantly orphans old cache keys.
    const versionKey = `timesheet_history_version:${userId}`;
    await RedisService.setWithTTL(versionKey, Date.now().toString(), 86400);
  }

  static async getDay(
    userId: number,
    date: string,
  ): Promise<Timesheet | null> {
    return timesheetRepository.findByUserAndDate(userId, date);
  }

  private static historyPromiseCache = new Map<string, Promise<Timesheet[]>>();

  static async getHistory(
    userId: number,
    options: TimesheetHistoryOptions = {},
  ): Promise<Timesheet[]> {
    const versionKey = `timesheet_history_version:${userId}`;
    let version = await RedisService.get(versionKey);
    if (!version) {
      version = Date.now().toString();
      await RedisService.setWithTTL(versionKey, version, 86400);
    }

    const cacheKey = `timesheet_history_v2:${userId}:${version}:${JSON.stringify(options)}`;

    if (this.historyPromiseCache.has(cacheKey)) {
      return this.historyPromiseCache.get(cacheKey)!;
    }

    const computePromise = (async () => {
      const cached = await RedisService.get(cacheKey);
      if (cached) {
        try {
          return JSON.parse(cached);
        } catch (e) { }
      }

      const result = await timesheetRepository.findHistory(userId, options);
      await RedisService.setWithTTL(cacheKey, JSON.stringify(result), 300);
      return result;
    })();

    this.historyPromiseCache.set(cacheKey, computePromise);
    try {
      return await computePromise;
    } finally {
      this.historyPromiseCache.delete(cacheKey);
    }
  }
}
