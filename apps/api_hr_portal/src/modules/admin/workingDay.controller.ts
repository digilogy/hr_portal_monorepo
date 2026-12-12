import { Request, Response } from "express";
import { AppDataSource, EmployeeData, EmployeeShiftAssignment } from "@hr-portal/database";
import { logger } from "@hr-portal/logger";
import { AuthRequest } from "../../middlewares/auth.middleware";
import { workingDayRepository } from "./workingDay.repository";
import { canonicalWeeklyOff, entryAppliesTo, WorkingDayEntry } from "./workingDay.rules";
import { normalizeAllowedTimings, resolveWeeklyOff } from "./shiftRules";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_DATES = 60;

function isRealDate(value: unknown): value is string {
  if (typeof value !== "string" || !DATE_RE.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && v.trim() !== "").map((v) => v.trim()) : [];
}

type Parsed = { ok: true; entry: Omit<WorkingDayEntry, "id"> } | { ok: false; message: string };

function parseBody(body: any): Parsed {
  const reason = typeof body?.reason === "string" ? body.reason.trim() : "";
  if (!reason) return { ok: false, message: "Enter a reason." };

  const dates = [...new Set(stringList(body?.dates))].sort();
  if (dates.length === 0) return { ok: false, message: "Select at least one date." };
  if (dates.length > MAX_DATES) return { ok: false, message: `Select at most ${MAX_DATES} dates.` };
  if (!dates.every(isRealDate)) return { ok: false, message: "Dates must be valid (YYYY-MM-DD)." };

  const scope = body?.scope;
  if (scope !== "department" && scope !== "weeklyOff") return { ok: false, message: "Choose who it applies to." };

  const allDepartments = scope === "department" && body?.allDepartments === true;
  const departments = scope === "department" && !allDepartments ? stringList(body?.departments) : [];
  if (scope === "department" && !allDepartments && departments.length === 0) {
    return { ok: false, message: "Select all departments or at least one department." };
  }
  const weeklyOffGroups = scope === "weeklyOff" ? stringList(body?.weeklyOffGroups) : [];
  if (scope === "weeklyOff" && weeklyOffGroups.length === 0) {
    return { ok: false, message: "Select at least one weekly off group." };
  }

  const timingMode = body?.timingMode;
  if (timingMode !== "custom" && timingMode !== "saturday" && timingMode !== "weekday") {
    return { ok: false, message: "Choose a timing." };
  }
  let customTiming: string | null = null;
  if (timingMode === "custom") {
    const checked = normalizeAllowedTimings(`${body?.customStart ?? ""} - ${body?.customEnd ?? ""}`);
    if (!checked.ok) return { ok: false, message: `Custom timing: ${checked.reason}.` };
    if (checked.value.includes(",")) return { ok: false, message: "Custom timing must be one start and end time." };
    // Same-day timing only: the hours and the timesheet slots assume the end is after the start.
    const [start, end] = checked.value.split(" - ");
    if (end <= start) return { ok: false, message: "Custom timing: end time must be after start time." };
    customTiming = checked.value;
  }

  return { ok: true, entry: { reason, dates, scope, allDepartments, departments, weeklyOffGroups, timingMode, customTiming } };
}

async function loadPeople(): Promise<Array<{ department: string | null; weeklyOff: string }>> {
  const employees = await AppDataSource.getRepository(EmployeeData).find({ select: ["employeeId", "department"] });
  const assignments = await AppDataSource.getRepository(EmployeeShiftAssignment).find({ relations: ["shift"] });
  const byId = new Map(assignments.map((a) => [a.employeeId, a]));
  return employees.map((e) => {
    const a = e.employeeId ? byId.get(e.employeeId) : undefined;
    return {
      department: e.department?.trim() || null,
      weeklyOff: canonicalWeeklyOff(resolveWeeklyOff(a?.weeklyOff, a?.shift?.offDays)),
    };
  });
}

function fail(res: Response, context: string, error: unknown): void {
  const message = error instanceof Error ? error.message : "Unknown error";
  logger.error("WorkingDayController", context, { error: message });
  res.status(500).json({ message });
}

export class WorkingDayController {
  static async list(_req: Request, res: Response): Promise<void> {
    try {
      res.status(200).json(await workingDayRepository.findAll());
    } catch (error) {
      fail(res, "Failed to list working days", error);
    }
  }

  /** Departments and weekly off groups to choose from, with how many employees each has. */
  static async options(_req: Request, res: Response): Promise<void> {
    try {
      const people = await loadPeople();
      const departments = new Map<string, number>();
      const weeklyOffs = new Map<string, number>();
      for (const p of people) {
        if (p.department) departments.set(p.department, (departments.get(p.department) ?? 0) + 1);
        weeklyOffs.set(p.weeklyOff, (weeklyOffs.get(p.weeklyOff) ?? 0) + 1);
      }
      const toList = (m: Map<string, number>) =>
        [...m.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([value, count]) => ({ value, count }));
      res.status(200).json({ departments: toList(departments), weeklyOffGroups: toList(weeklyOffs) });
    } catch (error) {
      fail(res, "Failed to load working day options", error);
    }
  }

  /** How many employees a selection matches, before saving. */
  static async preview(req: Request, res: Response): Promise<void> {
    try {
      const parsed = parseBody({ reason: "preview", dates: ["2000-01-01"], timingMode: "weekday", ...req.body });
      if (!parsed.ok) {
        res.status(400).json({ message: parsed.message });
        return;
      }
      const entry = { id: 0, ...parsed.entry };
      const people = await loadPeople();
      res.status(200).json({ matched: people.filter((p) => entryAppliesTo(entry, p)).length });
    } catch (error) {
      fail(res, "Failed to preview working day", error);
    }
  }

  static async create(req: AuthRequest, res: Response): Promise<void> {
    try {
      const parsed = parseBody(req.body);
      if (!parsed.ok) {
        res.status(400).json({ message: parsed.message });
        return;
      }
      const saved = await workingDayRepository.create({ ...parsed.entry, createdBy: req.user?.email ?? null });
      res.status(201).json(saved);
    } catch (error) {
      fail(res, "Failed to create working day", error);
    }
  }

  static async update(req: AuthRequest, res: Response): Promise<void> {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id)) {
        res.status(400).json({ message: "Invalid id" });
        return;
      }
      const parsed = parseBody(req.body);
      if (!parsed.ok) {
        res.status(400).json({ message: parsed.message });
        return;
      }
      const saved = await workingDayRepository.update(id, parsed.entry);
      if (!saved) {
        res.status(404).json({ message: "Working day not found" });
        return;
      }
      res.status(200).json(saved);
    } catch (error) {
      fail(res, "Failed to update working day", error);
    }
  }

  static async remove(req: Request, res: Response): Promise<void> {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id)) {
        res.status(400).json({ message: "Invalid id" });
        return;
      }
      const removed = await workingDayRepository.delete(id);
      if (!removed) {
        res.status(404).json({ message: "Working day not found" });
        return;
      }
      res.status(204).send();
    } catch (error) {
      fail(res, "Failed to delete working day", error);
    }
  }
}
