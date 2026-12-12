import { EmployeeData, UserRole } from "@hr-portal/database";
import { AccessService } from "../access/access.service";
import {
  ReportFilters,
  buildReportFilterOptions,
  buildDepartmentFilterOptions,
  filterEmployeesByReportFilters,
  DEFAULT_REPORT_FILTERS,
} from "./reportFilters";
import { teamReportsRepository, TimesheetHoursStats } from "./teamReports.repository";
import { inferTaskCategory } from "./taskCategorizer";
import { getTimesheetTaskExportRows, buildExcelBuffer, buildPdfBuffer } from "./teamReports.export";
import { RedisService } from "@hr-portal/auth";
import { parseDayTiming } from "../admin/shiftRules";
import { workingDayRepository } from "../admin/workingDay.repository";
import { buildEmployeeWorkingDays } from "../admin/workingDay.rules";

export interface TeamMemberNode {
  key: string;
  employeeId: string;
  name: string;
  email: string;
  role: string;
  department: string;
  manager: string;
  hod: string;
  phone: string;
  status: string;
  hours: number;
  utilization: number;
  timesheetStatus: "Submitted" | "Pending";
  children?: TeamMemberNode[];
}

export type RosterCardFilter =
  | "all"
  | "active"
  | "Submitted"
  | "Pending"
  | "on_track"
  | "needs_attention";

export interface PaginatedTeamRosterResult {
  members: TeamMemberNode[];
  total: number;
  page: number;
  pageSize: number;
  viewMode: "flat" | "tree";
  summary: {
    totalMembers: number;
    submittedCount: number;
    pendingCount: number;
    avgUtilization: number;
    teamStats?: any;
    attentionMembers?: any[];
  };
}

const TEAM_ROSTER_TREE_THRESHOLD = 200;

export interface UserReportRow {
  key: string;
  empId: string;
  name: string;
  department: string;
  manager: string;
  hours: number;
  utilization: number;
  status: "Submitted" | "Pending";
}

export interface PaginatedReportResult<T> {
  rows: T[];
  total: number;
  page: number;
  pageSize: number;
}

export interface ManagerReportRow {
  key: string;
  managerName: string;
  department: string;
  teamSize: number;
  totalHours: number;
  avgUtilization: number;
  status: string;
}

export interface DepartmentReportRow {
  key: string;
  department: string;
  hod: string;
  headcount: number;
  totalHours: number;
  avgUtilization: number;
}

export interface OrganizationReportRow {
  key: string;
  period: string;
  headcount: number;
  expectedHours: number;
  loggedHours: number;
  utilization: number;
}

export interface DashboardSummary {
  totalEmployees: number;
  totalLoggedHours: number;
  avgUtilization: number;
  timesheetsSubmitted: number;
  departments: DepartmentReportRow[];
  filterOptions: {
    departments: string[];
  };
  totalSignUpUsers: number;
  signedUpUsersList?: Array<{
    employeeId: string;
    name: string;
    email: string;
    department: string;
  }>;
}

export interface WorkforcePulseDay {
  date: string;
  submittedCount: number;
  totalHours: number;
  rate: number;
}

export interface WorkforcePulseDayOfWeek {
  day: string;
  hours: number;
  entryCount: number;
}

export interface WorkforcePulseTaskType {
  taskType: string;
  hours: number;
  slotCount: number;
  pct: number;
}

export interface WorkforcePulseHour {
  hour: number;
  label: string;
  hours: number;
  slotCount: number;
}

export interface DepartmentUtilizationItem {
  department: string;
  totalHours: number;
  headcount: number;
  avgUtilization: number;
}

export interface ManagerComplianceItem {
  managerName: string;
  department: string;
  teamSize: number;
  totalHours: number;
  compliancePercentage: number;
  statusBand: "on_time" | "partial" | "lagging";
}

export interface ManagerComplianceSummary {
  totalManagers: number;
  onTimeCount: number;
  onTimePct: number;
  partialCount: number;
  partialPct: number;
  laggingCount: number;
  laggingPct: number;
}

export interface WorkforcePulseResult {
  employeesInScope: number;
  fromDate: string;
  toDate: string;
  summary: {
    avgDailyCompliance: number;
    peakDayOfWeek: string;
    dominantTaskType: string;
    totalLoggedHours: number;
  };
  dailyActivity: WorkforcePulseDay[];
  byDayOfWeek: WorkforcePulseDayOfWeek[];
  distribution?: Array<{
    category: string;
    hours: number;
    percentage: number;
    rate: number;
  }>;
  byTaskType: WorkforcePulseTaskType[];
  byHour: WorkforcePulseHour[];
  departmentUtilization?: DepartmentUtilizationItem[];
  departmentSummary?: {
    totalDepartments: number;
    activeDepartments: number;
  };
  managerCompliance?: ManagerComplianceItem[];
  managerComplianceSummary?: ManagerComplianceSummary;
}

function calculateSlotHours(timeSlot: string): number | null {
  if (!timeSlot || timeSlot === "—") return null;
  const firstSlot = timeSlot.split(",")[0].trim();
  const parts = firstSlot.split(/\s*[-–—]\s*/);
  if (parts.length !== 2) return null;

  const parseTime = (timeStr: string) => {
    const match = timeStr.trim().toLowerCase().match(/(\d+)(?:\s*[:.]\s*(\d+))?\s*(am|pm)?/);
    if (!match) return 0;
    let h = parseInt(match[1], 10);
    let m = match[2] ? parseInt(match[2], 10) : 0;
    const period = match[3];
    if (period === "pm" && h !== 12) h += 12;
    if (period === "am" && h === 12) h = 0;
    return h + m / 60;
  };

  const start = parseTime(parts[0]);
  const end = parseTime(parts[1]);
  let diff = end - start;
  if (diff < 0) diff += 24;
  return diff;
}

function parseTimeSlotBounds(timeSlot: string): { start: number; end: number } | null {
  if (!timeSlot || timeSlot === "—") return null;
  const firstSlot = timeSlot.split(",")[0].trim();
  const parts = firstSlot.split(/\s*[-–—]\s*/);
  if (parts.length !== 2) return null;

  const parseTime = (timeStr: string) => {
    const match = timeStr.trim().toLowerCase().match(/(\d+)(?:\s*[:.]\s*(\d+))?\s*(am|pm)?/);
    if (!match) return 0;
    let h = parseInt(match[1], 10);
    let m = match[2] ? parseInt(match[2], 10) : 0;
    const period = match[3];
    if (period === "pm" && h !== 12) h += 12;
    if (period === "am" && h === 12) h = 0;
    return h + m / 60;
  };

  const start = parseTime(parts[0]);
  let end = parseTime(parts[1]);
  if (end < start) end += 24;
  return { start, end };
}

function distributeSlotToHourlyBuckets(
  hourStats: Map<number, { hours: number; slotCount: number }>,
  timeSlot: string,
): void {
  const bounds = parseTimeSlotBounds(timeSlot);
  if (!bounds) return;

  const { start, end } = bounds;
  if (end <= start) return;

  let hour = Math.floor(start);
  const endHour = Math.floor(end - 0.0001);

  while (hour <= endHour) {
    const hourStart = Math.max(start, hour);
    const hourEnd = Math.min(end, hour + 1);
    if (hourEnd > hourStart) {
      const bucketHour = hour % 24;
      const bucket = hourStats.get(bucketHour) ?? { hours: 0, slotCount: 0 };
      bucket.hours += hourEnd - hourStart;
      if (hour === Math.floor(start)) bucket.slotCount += 1;
      hourStats.set(bucketHour, bucket);
    }
    hour += 1;
  }
}

function formatHourLabel(hour: number): string {
  return `${hour.toString().padStart(2, '0')}:00`;
}

function buildHourlySeries(
  hourStats: Map<number, { hours: number; slotCount: number }>,
  startHour = 0,
  endHour = 23,
): WorkforcePulseHour[] {
  const result: WorkforcePulseHour[] = [];
  for (let hour = startHour; hour <= endHour; hour += 1) {
    const stats = hourStats.get(hour) ?? { hours: 0, slotCount: 0 };
    result.push({
      hour,
      label: formatHourLabel(hour),
      hours: stats.hours,
      slotCount: stats.slotCount,
    });
  }
  return result;
}

function formatDate(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function parseDate(value: string): Date {
  return new Date(`${value}T00:00:00`);
}

function addDays(date: Date, days: number): Date {
  const next = new Date(date);
  next.setDate(next.getDate() + days);
  return next;
}

function startOfWeek(date: Date): Date {
  const result = new Date(date);
  const day = result.getDay();
  const diff = day === 0 ? -6 : 1 - day;
  result.setDate(result.getDate() + diff);
  result.setHours(0, 0, 0, 0);
  return result;
}

function endOfWeek(date: Date): Date {
  const result = startOfWeek(date);
  result.setDate(result.getDate() + 6);
  return result;
}

function getDefaultDateRange(fromDate?: string, toDate?: string) {
  if (fromDate && toDate) {
    return { from: fromDate, to: toDate };
  }

  const to = toDate ? parseDate(toDate) : new Date();
  const from = fromDate ? parseDate(fromDate) : startOfWeek(to);
  return {
    from: formatDate(from),
    to: formatDate(to),
  };
}

function getWorkingDays(from: string, to: string): number {
  let count = 0;
  let current = parseDate(from);
  const end = parseDate(to);

  while (current <= end) {
    const day = current.getDay();
    if (day !== 0) count++;
    current = addDays(current, 1);
  }

  return Math.max(count, 1);
}

const dayNames = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

function isDayMatch(date: Date, conditionsStr: string): boolean {
  if (!conditionsStr) return false;
  
  const dayPrefix = dayNames[date.getDay()].toLowerCase().substring(0, 3);
  const conditions = conditionsStr.toLowerCase().split(",").map(c => c.trim());
  const occurrence = Math.ceil(date.getDate() / 7);
  
  for (const condition of conditions) {
    if (!condition.includes(dayPrefix)) continue;
    
    const has1st = condition.includes("1st");
    const has2nd = condition.includes("2nd");
    const has3rd = condition.includes("3rd");
    const has4th = condition.includes("4th");
    const has5th = condition.includes("5th");
    
    const hasOccurrenceRule = has1st || has2nd || has3rd || has4th || has5th;
    
    if (hasOccurrenceRule) {
      if (has1st && occurrence === 1) return true;
      if (has2nd && occurrence === 2) return true;
      if (has3rd && occurrence === 3) return true;
      if (has4th && occurrence === 4) return true;
      if (has5th && occurrence === 5) return true;
    } else {
      return true;
    }
  }
  
  return false;
}

async function getExpectedHoursMap(
  employees: EmployeeData[],
  from: string,
  to: string,
): Promise<Map<string, number>> {
  const result = new Map<string, number>();
  if (employees.length === 0) return result;

  const employeeIds = employees.map(e => e.employeeId?.trim()).filter(Boolean) as string[];
  const shiftsMap = await teamReportsRepository.getEmployeeShiftAssignments(employeeIds);

  const defaultWorkingDays = getWorkingDays(from, to);

  // Off days that Working Day entries turn into working days, with their hours, inside the period.
  const workingDayEntries = (await workingDayRepository.findAll()).filter((e) => e.dates.some((d) => d >= from && d <= to));
  const workingDayHours = (emp: EmployeeData, shiftInfo: any): Map<string, number> => {
    const hoursByDate = new Map<string, number>();
    if (workingDayEntries.length === 0) return hoursByDate;
    const days = buildEmployeeWorkingDays(
      workingDayEntries,
      {
        department: emp.department,
        weeklyOff: shiftInfo?.offDays,
        allowedTimings: shiftInfo?.shiftTimings,
        halfDay: shiftInfo?.halfDay,
      },
      [], // reports have always ignored public holidays
    );
    for (const day of days) if (day.date >= from && day.date <= to) hoursByDate.set(day.date, day.hours);
    return hoursByDate;
  };

  for (const emp of employees) {
    const emailKey = (emp.officialEmailId || "").toLowerCase();
    const shiftInfo = emp.employeeId ? shiftsMap.get(emp.employeeId.trim()) : null;

    if (!shiftInfo || (!shiftInfo.shiftTimings && !shiftInfo.offDays && !shiftInfo.halfDay)) {
      let extra = 0;
      for (const hours of workingDayHours(emp, shiftInfo).values()) extra += hours;
      result.set(emailKey, defaultWorkingDays * 8.5 + extra);
      continue;
    }

    const forcedHours = workingDayHours(emp, shiftInfo);

    let totalHours = 0;
    let current = parseDate(from);
    const end = parseDate(to);

    let fullDayHours = 8.5;
    if (shiftInfo.shiftTimings) {
      const parsed = calculateSlotHours(shiftInfo.shiftTimings);
      if (parsed) fullDayHours = parsed;
    }

    // One or more days with their own timing, e.g. "Sat (08:00 - 12:30)" or "Sat, Sun (09:30 - 19:30)".
    const halfDay = parseDayTiming(shiftInfo.halfDay);

    while (current <= end) {
      const offDaysStr = shiftInfo.offDays || "Sunday";
      const isOff = isDayMatch(current, offDaysStr);
      const forced = isOff ? forcedHours.get(formatDate(current)) : undefined;

      if (forced !== undefined) {
        totalHours += forced;
      } else if (!isOff) {
        if (halfDay && halfDay.days.includes(current.getDay())) {
          const parsed = calculateSlotHours(`${halfDay.start} - ${halfDay.end}`);
          totalHours += parsed || fullDayHours / 2;
        } else {
          totalHours += fullDayHours;
        }
      }
      current = addDays(current, 1);
    }

    result.set(emailKey, Math.max(totalHours, 0));
  }

  return result;
}

function formatPeriodLabel(from: Date, to: Date): string {
  const monthNames = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun",
    "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
  ];
  const fromLabel = `${monthNames[from.getMonth()]} ${from.getDate()}`;
  const toLabel = `${monthNames[to.getMonth()]} ${to.getDate()}, ${to.getFullYear()}`;
  return `${fromLabel} - ${toLabel}`;
}

function normalizeGroupKey(value: string): string {
  return value.trim().replace(/\s+/g, " ").toLowerCase();
}

function trackLabel(labels: Map<string, number>, rawLabel: string): void {
  const trimmed = rawLabel.trim().replace(/\s+/g, " ");
  if (!trimmed || trimmed === "—") return;
  labels.set(trimmed, (labels.get(trimmed) ?? 0) + 1);
}

function pickDisplayLabel(
  labels: Map<string, number>,
  fallback: string,
): string {
  if (labels.size === 0) return fallback;
  return [...labels.entries()].sort((a, b) => b[1] - a[1])[0][0];
}

function buildUserRows(
  employees: EmployeeData[],
  hoursByEmail: Map<string, TimesheetHoursStats>,
  expectedHoursMap: Map<string, number>,
): UserReportRow[] {
  return employees.map((employee, index) => {
    const emailKey = (employee.officialEmailId || "").toLowerCase();
    const stats = hoursByEmail.get(emailKey) ?? { hours: 0, hasEntry: false };
    const expectedHours = expectedHoursMap.get(emailKey) ?? 0;
    const utilization =
      expectedHours > 0
        ? parseFloat(((stats.hours / expectedHours) * 100).toFixed(4))
        : 0;

    return {
      key: employee.employeeId || emailKey || `row-${index}`,
      empId: employee.employeeId || "—",
      name: employee.fullName || "—",
      department: employee.department || "—",
      manager: employee.directManagerName || "—",
      hours: stats.hours,
      utilization,
      status: (stats.hasEntry && stats.hours > 0) ? "Submitted" : "Pending",
    };
  });
}

function employeeRecordScore(employee: EmployeeData): number {
  let score = 0;
  if (employee.employeeId?.trim()) score += 4;
  if (employee.officialEmailId?.trim()) score += 2;
  if (employee.directManagerEmployeeId?.trim()) score += 1;
  if (employee.fullName?.trim()) score += 1;
  return score;
}

function preferEmployeeRecord(
  candidate: EmployeeData,
  current: EmployeeData,
): EmployeeData {
  const candidateTime = candidate.updatedAt?.getTime() ?? 0;
  const currentTime = current.updatedAt?.getTime() ?? 0;
  if (candidateTime !== currentTime) {
    return candidateTime > currentTime ? candidate : current;
  }
  return employeeRecordScore(candidate) >= employeeRecordScore(current)
    ? candidate
    : current;
}

function normalizePersonName(name?: string): string {
  return (name || "").trim().toLowerCase().replace(/\s+/g, " ");
}

function preferEmployeeRecordForHierarchy(
  candidate: EmployeeData,
  current: EmployeeData,
  validManagerIds: Set<string>,
): EmployeeData {
  const candidateManager = candidate.directManagerEmployeeId?.trim();
  const currentManager = current.directManagerEmployeeId?.trim();
  const candidateValid = candidateManager
    ? validManagerIds.has(candidateManager)
    : false;
  const currentValid = currentManager ? validManagerIds.has(currentManager) : false;

  if (candidateValid !== currentValid) {
    return candidateValid ? candidate : current;
  }

  return preferEmployeeRecord(candidate, current);
}

/** Merge rows that share employee id, email, or exact full name. */
function dedupeEmployeeRecords(employees: EmployeeData[]): EmployeeData[] {
  if (employees.length === 0) return [];

  const parent = new Map<number, number>();
  for (const employee of employees) {
    parent.set(employee.id, employee.id);
  }

  const find = (id: number): number => {
    let root = id;
    while (parent.get(root) !== root) {
      root = parent.get(root)!;
    }

    let current = id;
    while (current !== root) {
      const next = parent.get(current)!;
      parent.set(current, root);
      current = next;
    }

    return root;
  };

  const union = (a: number, b: number) => {
    const rootA = find(a);
    const rootB = find(b);
    if (rootA !== rootB) {
      parent.set(rootB, rootA);
    }
  };

  const employeeIdIndex = new Map<string, number>();
  const emailIndex = new Map<string, number>();
  const nameIndex = new Map<string, number>();

  for (const employee of employees) {
    const employeeId = employee.employeeId?.trim();
    const email = employee.officialEmailId?.trim().toLowerCase();
    const name = normalizePersonName(employee.fullName);

    if (employeeId) {
      const existing = employeeIdIndex.get(employeeId);
      if (existing !== undefined) union(employee.id, existing);
      else employeeIdIndex.set(employeeId, employee.id);
    }

    if (email) {
      const existing = emailIndex.get(email);
      if (existing !== undefined) union(employee.id, existing);
      else emailIndex.set(email, employee.id);
    }

    if (name) {
      const existing = nameIndex.get(name);
      if (existing !== undefined) union(employee.id, existing);
      else nameIndex.set(name, employee.id);
    }
  }

  const validManagerIds = new Set(
    employees.map((employee) => employee.employeeId?.trim()).filter(Boolean) as string[],
  );

  const groups = new Map<number, EmployeeData[]>();
  for (const employee of employees) {
    const root = find(employee.id);
    const bucket = groups.get(root) ?? [];
    bucket.push(employee);
    groups.set(root, bucket);
  }

  return [...groups.values()].map((group) =>
    group.reduce((best, current) =>
      preferEmployeeRecordForHierarchy(current, best, validManagerIds),
    ),
  );
}

function getEmployeeIdentityKeys(employee: EmployeeData): string[] {
  const keys: string[] = [];
  const employeeId = employee.employeeId?.trim();
  const email = employee.officialEmailId?.trim().toLowerCase();
  const name = normalizePersonName(employee.fullName);

  if (employeeId) keys.push(`id:${employeeId}`);
  if (email) keys.push(`email:${email}`);
  if (name) keys.push(`name:${name}`);

  return keys.length > 0 ? keys : [`row:${employee.id}`];
}

function getEmployeeNodeKey(employee: EmployeeData): string {
  return getEmployeeIdentityKeys(employee)[0];
}

function isEmployeeAlreadyPlaced(
  employee: EmployeeData,
  placedKeys: Set<string>,
): boolean {
  return getEmployeeIdentityKeys(employee).some((key) => placedKeys.has(key));
}

function markEmployeePlaced(employee: EmployeeData, placedKeys: Set<string>): void {
  for (const key of getEmployeeIdentityKeys(employee)) {
    placedKeys.add(key);
  }
}

/** HRBP portfolios should only collapse duplicate rows for the same employee id. */
function dedupeEmployeesByEmployeeId(employees: EmployeeData[]): EmployeeData[] {
  const byEmployeeId = new Map<string, EmployeeData>();
  const withoutId: EmployeeData[] = [];

  for (const employee of employees) {
    const employeeId = employee.employeeId?.trim();
    if (!employeeId) {
      withoutId.push(employee);
      continue;
    }

    const existing = byEmployeeId.get(employeeId);
    byEmployeeId.set(
      employeeId,
      existing ? preferEmployeeRecord(employee, existing) : employee,
    );
  }

  return [...byEmployeeId.values(), ...withoutId];
}

function buildTeamMemberNode(
  employee: EmployeeData,
  hoursByEmail: Map<string, TimesheetHoursStats>,
  expectedHoursMap: Map<string, number>,
): TeamMemberNode {
  const email = (employee.officialEmailId || "").toLowerCase();
  const stats = hoursByEmail.get(email) ?? { hours: 0, hasEntry: false };
  const expectedHours = expectedHoursMap.get(email) ?? 0;

  return {
    key: getEmployeeNodeKey(employee),
    employeeId: employee.employeeId || "—",
    name: employee.fullName || "—",
    email: employee.officialEmailId || "—",
    role: employee.jobTitle || "—",
    department: employee.department || "—",
    manager: employee.directManagerName || "—",
    hod: employee.hodEmployeeName || "—",
    phone: employee.officeMobileNumber || "—",
    status: employee.employmentStatus || "Active",
    hours: stats.hours,
    utilization:
      expectedHours > 0
        ? parseFloat(((stats.hours / expectedHours) * 100).toFixed(1))
        : 0,
    timesheetStatus: (stats.hasEntry && stats.hours > 0) ? "Submitted" : "Pending",
  };
}

function summarizeFlatTeamMembers(
  members: TeamMemberNode[],
  totalExpectedHours: number,
) {
  const submittedCount = members.filter(
    (member) => member.timesheetStatus === "Submitted",
  ).length;
  const totalHours = members.reduce((sum, member) => sum + member.hours, 0);
  const avgUtilization =
    totalExpectedHours > 0
      ? parseFloat(((totalHours / totalExpectedHours) * 100).toFixed(1))
      : 0;

  const activeCount = members.filter(
    (member) => member.status.toLowerCase() === "active",
  ).length;
  
  const teamStats = {
    total: members.length,
    submitted: submittedCount,
    pending: members.length - submittedCount,
    submissionRate: members.length > 0 ? (submittedCount / members.length) * 100 : 0,
    utilization: avgUtilization,
    activeCount,
    activeRate: members.length > 0 ? (activeCount / members.length) * 100 : 0,
    onTrack: avgUtilization >= 90,
  };

  const byIdentity = new Map<string, TeamMemberNode>();
  for (const member of members) {
    if (member.status.toLowerCase() !== "active") continue;
    if (member.timesheetStatus !== "Pending" && member.utilization >= 50) continue;
    if (!byIdentity.has(member.key)) {
      byIdentity.set(member.key, member);
    }
  }

  const attentionMembers = [...byIdentity.values()].sort((a, b) => {
    if (a.timesheetStatus !== b.timesheetStatus) {
      return a.timesheetStatus === "Pending" ? -1 : 1;
    }
    return a.utilization - b.utilization;
  });

  return {
    totalMembers: members.length,
    submittedCount,
    pendingCount: members.length - submittedCount,
    avgUtilization,
    teamStats,
    attentionMembers,
  };
}

function applyRosterCardFilter(
  members: TeamMemberNode[],
  rosterFilter: RosterCardFilter,
): TeamMemberNode[] {
  switch (rosterFilter) {
    case "active":
      return members.filter(
        (member) => member.status.toLowerCase() === "active",
      );
    case "Submitted":
      return members.filter((member) => member.timesheetStatus === "Submitted");
    case "Pending":
      return members.filter((member) => member.timesheetStatus === "Pending");
    case "on_track":
      return members.filter((member) => member.utilization >= 90);
    case "needs_attention":
      return members.filter((member) => member.utilization < 90);
    default:
      return members;
  }
}



function buildTeamTree(
  employees: EmployeeData[],
  rootManagerId: string | null,
  hoursByEmail: Map<string, TimesheetHoursStats>,
  expectedHoursMap: Map<string, number>,
): TeamMemberNode[] {
  const placedKeys = new Set<string>();
  const childrenByManager = new Map<string, EmployeeData[]>();

  for (const employee of employees) {
    const managerId = employee.directManagerEmployeeId?.trim() || "";
    if (!childrenByManager.has(managerId)) {
      childrenByManager.set(managerId, []);
    }
    childrenByManager.get(managerId)!.push(employee);
  }

  const buildNodes = (managerId: string): TeamMemberNode[] => {
    const reports = childrenByManager.get(managerId) ?? [];
    const nodes: TeamMemberNode[] = [];

    for (const employee of reports) {
      if (isEmployeeAlreadyPlaced(employee, placedKeys)) continue;
      markEmployeePlaced(employee, placedKeys);

      const nodeKey = getEmployeeNodeKey(employee);

      const email = (employee.officialEmailId || "").toLowerCase();
      const stats = hoursByEmail.get(email) ?? { hours: 0, hasEntry: false };
      const expectedHours = expectedHoursMap.get(email) ?? 0;
      const node: TeamMemberNode = {
        key: nodeKey,
        employeeId: employee.employeeId || "—",
        name: employee.fullName || "—",
        email: employee.officialEmailId || "—",
        role: employee.jobTitle || "—",
        department: employee.department || "—",
        manager: employee.directManagerName || "—",
        hod: employee.hodEmployeeName || "—",
        phone: employee.officeMobileNumber || "—",
        status: employee.employmentStatus || "Active",
        hours: stats.hours,
        utilization:
          expectedHours > 0
            ? parseFloat(((stats.hours / expectedHours) * 100).toFixed(1))
            : 0,
        timesheetStatus: (stats.hasEntry && stats.hours > 0) ? "Submitted" : "Pending",
      };

      const managerEmployeeId = employee.employeeId?.trim();
      if (managerEmployeeId) {
        const children = buildNodes(managerEmployeeId);
        if (children.length > 0) node.children = children;
      }

      nodes.push(node);
    }

    return nodes;
  };

  if (rootManagerId) {
    return buildNodes(rootManagerId);
  }

  const allIds = new Set(
    employees.map((employee) => employee.employeeId).filter(Boolean),
  );
  const roots = employees.filter(
    (employee) =>
      employee.employeeId &&
      (!employee.directManagerEmployeeId ||
        !allIds.has(employee.directManagerEmployeeId)),
  );

  return roots.flatMap((employee) => buildNodes(employee.employeeId!));
}

export class TeamReportsService {
  private static dashboardPromiseCache = new Map<string, Promise<DashboardSummary>>();
  private static userWisePromiseCache = new Map<string, Promise<UserReportRow[]>>();

  private static async getFilteredReportScopeEmployees(
    email: string,
    role: UserRole,
    filters?: ReportFilters,
  ): Promise<EmployeeData[]> {
    const employees = await AccessService.getReportScopeEmployees(email, role);
    return filterEmployeesByReportFilters(employees, filters ?? DEFAULT_REPORT_FILTERS);
  }

  static async getReportFilterOptions(email: string, role: UserRole) {
    const cacheKey = `report_filter_options:${email.toLowerCase()}:${role}`;
    const cached = await RedisService.get(cacheKey);
    if (cached) {
      try {
        return JSON.parse(cached);
      } catch {}
    }

    const employees = await AccessService.getReportScopeEmployees(email, role);
    const options = buildReportFilterOptions(employees);
    const result = {
      departments: options.departments,
      managers: options.managers,
      employees: options.employees,
    };
    await RedisService.setWithTTL(cacheKey, JSON.stringify(result), 600);
    return result;
  }

  static async getScopedReportFilterOptions(
    email: string,
    role: UserRole,
    filters: ReportFilters,
  ) {
    const cacheKey = `report_filter_scoped:${email.toLowerCase()}:${role}:${JSON.stringify(filters)}`;
    const cached = await RedisService.get(cacheKey);
    if (cached) {
      try {
        return JSON.parse(cached);
      } catch {}
    }

    const employees = await AccessService.getReportScopeEmployees(email, role);
    const scoped = filterEmployeesByReportFilters(employees, filters);
    const options = buildReportFilterOptions(scoped);
    const result = {
      managers: options.managers,
      employees: options.employees,
    };
    await RedisService.setWithTTL(cacheKey, JSON.stringify(result), 600);
    return result;
  }

  static async getTeamRoster(
    email: string,
    role: UserRole,
    fromDate?: string,
    toDate?: string,
    filters?: ReportFilters,
    rosterFilter: RosterCardFilter = "all",
    page = 1,
    pageSize = 50,
  ): Promise<PaginatedTeamRosterResult> {
    const range = getDefaultDateRange(fromDate, toDate);
    const employees = await AccessService.getAccessibleEmployees(email, role);
    const currentEmployee = await AccessService.getEmployeeByEmail(email);

    let rootManagerId: string | null = null;
    if (role === UserRole.MANAGER && currentEmployee?.employeeId) {
      rootManagerId = currentEmployee.employeeId;
    }

    const excludeSelf =
      (role === UserRole.MANAGER || role === UserRole.HRBP) &&
      currentEmployee?.employeeId;

    let visibleEmployees = excludeSelf
      ? employees.filter(
        (employee) => employee.employeeId !== currentEmployee.employeeId,
      )
      : employees;

    visibleEmployees = filterEmployeesByReportFilters(
      visibleEmployees,
      filters ?? DEFAULT_REPORT_FILTERS,
    );

    const emails = visibleEmployees
      .map((employee) => employee.officialEmailId)
      .filter(Boolean) as string[];
    const hoursByEmail = await teamReportsRepository.getTimesheetHoursByEmail(
      emails,
      range.from,
      range.to,
    );

    const expectedHoursMap = await getExpectedHoursMap(visibleEmployees, range.from, range.to);
    const totalExpectedHours = Array.from(expectedHoursMap.values()).reduce((a, b) => a + b, 0);

    const flatMembers = visibleEmployees.map((employee) =>
      buildTeamMemberNode(employee, hoursByEmail, expectedHoursMap),
    );

    const summary = summarizeFlatTeamMembers(
      flatMembers,
      totalExpectedHours,
    );

    const filteredMembers = applyRosterCardFilter(flatMembers, rosterFilter);
    const useTree =
      role === UserRole.MANAGER &&
      rosterFilter === "all" &&
      filteredMembers.length <= TEAM_ROSTER_TREE_THRESHOLD;

    if (useTree) {
      const members = buildTeamTree(
        visibleEmployees.filter((employee) =>
          filteredMembers.some(
            (member) => member.key === getEmployeeNodeKey(employee),
          ),
        ),
        rootManagerId,
        hoursByEmail,
        expectedHoursMap,
      );

      return {
        members,
        total: filteredMembers.length,
        page: 1,
        pageSize: filteredMembers.length,
        viewMode: "tree",
        summary,
      };
    }

    const safePage = Math.max(1, page);
    const safePageSize = Math.min(100, Math.max(1, pageSize));
    const start = (safePage - 1) * safePageSize;
    const pagedMembers = filteredMembers.slice(start, start + safePageSize);

    return {
      members: pagedMembers,
      total: filteredMembers.length,
      page: safePage,
      pageSize: safePageSize,
      viewMode: "flat",
      summary,
    };
  }

  static async getUserWiseReport(
    email: string,
    role: UserRole,
    fromDate?: string,
    toDate?: string,
    filters?: ReportFilters,
  ): Promise<UserReportRow[]> {
    const cacheKey = `report_userwise_v2:${email.toLowerCase()}:${role}:${fromDate || ""}:${toDate || ""}:${JSON.stringify(filters || {})}`;

    const cached = await RedisService.get(cacheKey);
    if (cached) {
      try {
        return JSON.parse(cached);
      } catch {}
    }

    if (this.userWisePromiseCache.has(cacheKey)) {
      return this.userWisePromiseCache.get(cacheKey)!;
    }

    const computePromise = (async () => {
      const range = getDefaultDateRange(fromDate, toDate);
      const employees = await this.getFilteredReportScopeEmployees(
        email,
        role,
        filters,
      );
      const emails = employees
        .map((employee) => employee.officialEmailId)
        .filter(Boolean) as string[];
      const hoursByEmail = await teamReportsRepository.getTimesheetHoursByEmail(
        emails,
        range.from,
        range.to,
      );
      const expectedHoursMap = await getExpectedHoursMap(employees, range.from, range.to);

      const rows = buildUserRows(employees, hoursByEmail, expectedHoursMap);

      let finalRows = rows;
      if (filters?.status && filters.status !== "all") {
        finalRows = rows.filter((r) => r.status === filters.status);
      }

      await RedisService.setWithTTL(cacheKey, JSON.stringify(finalRows), 180);
      return finalRows;
    })();

    this.userWisePromiseCache.set(cacheKey, computePromise);
    try {
      return await computePromise;
    } finally {
      this.userWisePromiseCache.delete(cacheKey);
    }
  }

  static async getUserWiseReportPaginated(
    email: string,
    role: UserRole,
    fromDate?: string,
    toDate?: string,
    page = 1,
    pageSize = 10,
    filters?: ReportFilters,
  ): Promise<PaginatedReportResult<UserReportRow>> {
    const range = getDefaultDateRange(fromDate, toDate);
    const employees = await this.getFilteredReportScopeEmployees(
      email,
      role,
      filters,
    );
    const safePage = Math.max(1, page);
    const safePageSize = Math.min(100, Math.max(1, pageSize));

    if (filters?.status && filters.status !== "all") {
      const allRows = await this.getUserWiseReport(email, role, fromDate, toDate, filters);
      const total = allRows.length;
      const start = (safePage - 1) * safePageSize;
      const pagedRows = allRows.slice(start, start + safePageSize);

      return {
        rows: pagedRows,
        total,
        page: safePage,
        pageSize: safePageSize,
      };
    }

    const total = employees.length;
    const start = (safePage - 1) * safePageSize;
    const pagedEmployees = employees.slice(start, start + safePageSize);
    const emails = pagedEmployees
      .map((employee) => employee.officialEmailId)
      .filter(Boolean) as string[];
    const hoursByEmail = await teamReportsRepository.getTimesheetHoursByEmail(
      emails,
      range.from,
      range.to,
    );
    const expectedHoursMap = await getExpectedHoursMap(pagedEmployees, range.from, range.to);

    return {
      rows: buildUserRows(pagedEmployees, hoursByEmail, expectedHoursMap),
      total,
      page: safePage,
      pageSize: safePageSize,
    };
  }

  static async getManagerWiseReport(
    email: string,
    role: UserRole,
    fromDate?: string,
    toDate?: string,
    filters?: ReportFilters,
  ): Promise<ManagerReportRow[]> {
    const userRows = await this.getUserWiseReport(
      email,
      role,
      fromDate,
      toDate,
      filters,
    );
    const employees = await this.getFilteredReportScopeEmployees(
      email,
      role,
      filters,
    );
    const employeeById = new Map(
      employees
        .filter((employee) => employee.employeeId)
        .map((employee) => [employee.employeeId!, employee]),
    );

    const managerMap = new Map<
      string,
      {
        labels: Map<string, number>;
        departmentLabels: Map<string, number>;
        teamSize: number;
        totalHours: number;
        utilizations: number[];
      }
    >();

    for (const row of userRows) {
      const rawManagerName =
        row.manager && row.manager !== "—" ? row.manager : "Unassigned";
      const managerKey = normalizeGroupKey(rawManagerName);
      const employee = employeeById.get(row.empId);
      const rawDepartment =
        row.department && row.department !== "—"
          ? row.department
          : employee?.department || "Unassigned";
      const current = managerMap.get(managerKey) ?? {
        labels: new Map<string, number>(),
        departmentLabels: new Map<string, number>(),
        teamSize: 0,
        totalHours: 0,
        utilizations: [],
      };
      trackLabel(current.labels, rawManagerName);
      trackLabel(current.departmentLabels, rawDepartment);
      current.teamSize += 1;
      current.totalHours += row.hours;
      current.utilizations.push(row.utilization);
      managerMap.set(managerKey, current);
    }

    let results = [...managerMap.entries()].map(([managerKey, stats], index) => {
      const avgUtilization =
        stats.utilizations.length > 0
          ? parseFloat(
            (
              stats.utilizations.reduce((sum, value) => sum + value, 0) /
              stats.utilizations.length
            ).toFixed(1),
          )
          : 0;

      let status = "On Track";
      if (avgUtilization > 100) status = "Overutilized";
      else if (avgUtilization < 90) status = "Needs Attention";

      return {
        key: managerKey || String(index + 1),
        managerName: pickDisplayLabel(stats.labels, "Unassigned"),
        department: pickDisplayLabel(stats.departmentLabels, "Unassigned"),
        teamSize: stats.teamSize,
        totalHours: stats.totalHours,
        avgUtilization,
        status,
      };
    });

    if (role === UserRole.MANAGER) {
      const currentEmployee = await AccessService.getEmployeeByEmail(email);
      const selfName = currentEmployee?.fullName?.trim();
      if (selfName) {
        const selfKey = normalizeGroupKey(selfName);
        results = results.filter(
          (row) => normalizeGroupKey(row.managerName) !== selfKey,
        );
      }
    }

    return results;
  }

  static async getDepartmentWiseReport(
    email: string,
    role: UserRole,
    fromDate?: string,
    toDate?: string,
    filters?: ReportFilters,
  ): Promise<DepartmentReportRow[]> {
    const userRows = await this.getUserWiseReport(
      email,
      role,
      fromDate,
      toDate,
      filters,
    );
    const employees = await this.getFilteredReportScopeEmployees(
      email,
      role,
      filters,
    );

    const deptMap = new Map<
      string,
      {
        labels: Map<string, number>;
        hodLabels: Map<string, number>;
        headcount: number;
        totalHours: number;
        utilizations: number[];
      }
    >();

    const employeeById = new Map<string, EmployeeData>();
    for (const emp of employees) {
      if (emp.employeeId) {
        employeeById.set(emp.employeeId, emp);
      }
    }

    for (const row of userRows) {
      const employee = employeeById.get(row.empId);
      const rawDepartment =
        row.department && row.department !== "—" ? row.department : "Unassigned";
      const departmentKey = normalizeGroupKey(rawDepartment);
      const current = deptMap.get(departmentKey) ?? {
        labels: new Map<string, number>(),
        hodLabels: new Map<string, number>(),
        headcount: 0,
        totalHours: 0,
        utilizations: [],
      };
      trackLabel(current.labels, rawDepartment);
      if (employee?.hodEmployeeName) {
        trackLabel(current.hodLabels, employee.hodEmployeeName);
      }
      current.headcount += 1;
      current.totalHours += row.hours;
      current.utilizations.push(row.utilization);
      deptMap.set(departmentKey, current);
    }

    return [...deptMap.entries()].map(([departmentKey, stats], index) => ({
      key: departmentKey || String(index + 1),
      department: pickDisplayLabel(stats.labels, "Unassigned"),
      hod: pickDisplayLabel(stats.hodLabels, "—"),
      headcount: stats.headcount,
      totalHours: stats.totalHours,
      avgUtilization:
        stats.utilizations.length > 0
          ? parseFloat(
            (
              stats.utilizations.reduce((sum, value) => sum + value, 0) /
              stats.utilizations.length
            ).toFixed(4),
          )
          : 0,
    }));
  }

  static async getOrganizationWiseReport(
    email: string,
    role: UserRole,
  ): Promise<OrganizationReportRow[]> {
    if (role !== UserRole.ADMIN && !AccessService.isAdminEmail(email)) {
      return [];
    }

    const employees = await teamReportsRepository.findAllEmployees();
    const headcount = employees.length;

    const emails = employees
      .map((employee) => employee.officialEmailId)
      .filter(Boolean) as string[];

    const weekOffsets = [0, 1, 2, 3];
    const rows = await Promise.all(weekOffsets.map(async (weekOffset) => {
      const weekStart = addDays(startOfWeek(new Date()), -7 * weekOffset);
      const weekEnd = endOfWeek(weekStart);
      const from = formatDate(weekStart);
      const to = formatDate(weekEnd);
      const hoursByEmail = await teamReportsRepository.getTimesheetHoursByEmail(emails, from, to);
      const loggedHours = [...hoursByEmail.values()].reduce(
        (sum, stats) => sum + stats.hours,
        0,
      );
      const expectedHoursMap = await getExpectedHoursMap(employees, from, to);
      const expectedHours = Array.from(expectedHoursMap.values()).reduce((a, b) => a + b, 0);

      return {
        key: String(weekOffset + 1),
        period: formatPeriodLabel(weekStart, weekEnd),
        headcount,
        expectedHours,
        loggedHours: loggedHours,
        utilization:
          expectedHours > 0
            ? parseFloat(((loggedHours / expectedHours) * 100).toFixed(1))
            : 0,
      };
    }));

    return rows.sort((a, b) => Number(a.key) - Number(b.key));
  }

  static async getDashboardSummary(
    email: string,
    role: UserRole,
    fromDate?: string,
    toDate?: string,
    filters?: ReportFilters,
  ): Promise<DashboardSummary> {
    const cacheKey = `report_dash_v2:${email.toLowerCase()}:${role}:${fromDate || ""}:${toDate || ""}:${JSON.stringify(filters || {})}`;

    const cached = await RedisService.get(cacheKey);
    if (cached) {
      try {
        return JSON.parse(cached);
      } catch {}
    }

    if (this.dashboardPromiseCache.has(cacheKey)) {
      return this.dashboardPromiseCache.get(cacheKey)!;
    }

    const computePromise = (async () => {
      const employees = await AccessService.getAccessibleEmployees(email, role);
      const reportScopeEmployees = await AccessService.getReportScopeEmployees(
        email,
        role,
      );
      const [userRows, deptRows] = await Promise.all([
        this.getUserWiseReport(
          email,
          role,
          fromDate,
          toDate,
          filters,
        ),
        this.getDepartmentWiseReport(
          email,
          role,
          fromDate,
          toDate,
          filters,
        ),
      ]);

      const filteredEmployees = filterEmployeesByReportFilters(
        employees,
        filters ?? DEFAULT_REPORT_FILTERS,
      );

      const filteredUserRows = userRows;

      const totalLoggedHours = filteredUserRows.reduce(
        (sum, row) => sum + Math.round(row.hours * 60),
        0,
      ) / 60.0;
      const timesheetsSubmitted = filteredUserRows.filter(
        (row) => row.status === "Submitted",
      ).length;
      const avgUtilization =
        filteredUserRows.length > 0
          ? filteredUserRows.reduce((sum, row) => sum + row.utilization, 0) /
          filteredUserRows.length
          : 0;

      const filteredDepartments = [...deptRows].sort(
        (a, b) => b.avgUtilization - a.avgUtilization,
      );

      const emails = filteredEmployees
        .map((employee) => employee.officialEmailId?.trim().toLowerCase())
        .filter(Boolean) as string[];

      let totalSignUpUsers = 0;
      if (emails.length > 0) {
        totalSignUpUsers = await teamReportsRepository.getSignedUpUsersCountForEmails(emails);
      }

      const range = getDefaultDateRange(fromDate, toDate);
      const expectedHoursMap = await getExpectedHoursMap(filteredEmployees, range.from, range.to);
      const totalExpectedHours = Array.from(expectedHoursMap.values()).reduce((a, b) => a + b, 0);

      const result = {
        totalEmployees: filteredEmployees.length,
        totalLoggedHours: totalLoggedHours,
        totalExpectedHours: totalExpectedHours,
        avgUtilization: parseFloat(avgUtilization.toFixed(4)),
        timesheetsSubmitted,
        departments: filteredDepartments,
        filterOptions: {
          departments: buildDepartmentFilterOptions(reportScopeEmployees),
        },
        totalSignUpUsers,
      };

      await RedisService.setWithTTL(cacheKey, JSON.stringify(result), 180);
      return result;
    })();

    this.dashboardPromiseCache.set(cacheKey, computePromise);
    try {
      return await computePromise;
    } finally {
      this.dashboardPromiseCache.delete(cacheKey);
    }
  }

  static async getSignedUpUsers(
    email: string,
    role: UserRole,
    filters?: ReportFilters,
  ) {
    const employees = await AccessService.getAccessibleEmployees(email, role);
    const filteredEmployees = filterEmployeesByReportFilters(
      employees,
      filters ?? DEFAULT_REPORT_FILTERS,
    );

    const emails = filteredEmployees
      .map((employee) => employee.officialEmailId?.trim().toLowerCase())
      .filter(Boolean) as string[];

    if (emails.length > 0) {
      const users = await teamReportsRepository.findSignedUpUsersForEmails(emails);
      const empByEmail = new Map<string, EmployeeData>();
      for (const emp of filteredEmployees) {
        if (emp.officialEmailId) {
          empByEmail.set(emp.officialEmailId.trim().toLowerCase(), emp);
        }
      }
      return users.map(user => {
        const emp = empByEmail.get(user.email.toLowerCase());
        return {
          ...user,
          employeeId: emp?.employeeId || "-",
          department: emp?.department || "-",
        };
      });
    }
    return [];
  }

  private static async getReportExportSheets(
    email: string,
    role: UserRole,
    tab: string,
    fromDate?: string,
    toDate?: string,
    filters?: ReportFilters,
  ): Promise<{
    fileBaseName: string;
    sheets: Array<{ name: string; rows: Record<string, string | number>[] }>;
    periodLabel: string;
  }> {
    const range = getDefaultDateRange(fromDate, toDate);
    const fileSuffix = `${range.from}_to_${range.to}`;
    const periodLabel = `Period: ${range.from} to ${range.to}`;

    switch (tab) {
      case "manager": {
        const rows = await this.getManagerWiseReport(
          email,
          role,
          fromDate,
          toDate,
          filters,
        );
        return {
          fileBaseName: `manager-wise-report-${fileSuffix}`,
          periodLabel,
          sheets: [
            {
              name: "Manager-wise",
              rows: rows.map((row) => ({
                "Manager Name": row.managerName,
                Department: row.department,
                "Team Size": row.teamSize,
                "Total Logged Hours": row.totalHours,
                "Avg. Utilization (%)": row.avgUtilization,
                Status: row.status,
              })),
            },
          ],
        };
      }
      case "dept": {
        const rows = await this.getDepartmentWiseReport(
          email,
          role,
          fromDate,
          toDate,
          filters,
        );
        return {
          fileBaseName: `department-wise-report-${fileSuffix}`,
          periodLabel,
          sheets: [
            {
              name: "Department-wise",
              rows: rows.map((row) => ({
                Department: row.department,
                HOD: row.hod,
                Headcount: row.headcount,
                "Total Logged Hours": row.totalHours,
                "Avg. Utilization (%)": row.avgUtilization,
              })),
            },
          ],
        };
      }
      case "org": {
        if (role !== UserRole.ADMIN && !AccessService.isAdminEmail(email)) {
          throw new Error("Admin access only.");
        }
        const rows = await this.getOrganizationWiseReport(email, role);
        return {
          fileBaseName: `organization-wise-report-${fileSuffix}`,
          periodLabel,
          sheets: [
            {
              name: "Organization-wise",
              rows: rows.map((row) => ({
                Period: row.period,
                Headcount: row.headcount,
                "Expected Hours": row.expectedHours,
                "Logged Hours": row.loggedHours,
                "Utilization (%)": row.utilization,
              })),
            },
          ],
        };
      }
      case "user":
      default: {
        const employees = await this.getFilteredReportScopeEmployees(
          email,
          role,
          filters,
        );
        const rows = await this.getUserWiseReport(
          email,
          role,
          fromDate,
          toDate,
          filters,
        );
        const taskRows = await getTimesheetTaskExportRows(
          employees,
          range.from,
          range.to,
        );

        return {
          fileBaseName: `user-wise-report-${fileSuffix}`,
          periodLabel,
          sheets: [
            {
              name: "User-wise",
              rows: rows.map((row) => ({
                "Emp ID": row.empId,
                Employee: row.name,
                Department: row.department,
                "Reporting Manager": row.manager,
                "Logged Hours": row.hours,
                "Utilization (%)": row.utilization,
                Status: row.status,
              })),
            },
            {
              name: "Tasks",
              rows: taskRows,
            },
          ],
        };
      }
    }
  }

  static async exportExcelReport(
    email: string,
    role: UserRole,
    tab: string,
    fromDate?: string,
    toDate?: string,
    filters?: ReportFilters,
  ): Promise<{ buffer: Buffer; fileName: string }> {
    const { fileBaseName, sheets } = await this.getReportExportSheets(
      email,
      role,
      tab,
      fromDate,
      toDate,
      filters,
    );
    const [primarySheet, ...additionalSheets] = sheets;

    return {
      buffer: buildExcelBuffer(
        primarySheet.rows,
        primarySheet.name,
        additionalSheets,
      ),
      fileName: `${fileBaseName}.xlsx`,
    };
  }

  static async exportPdfReport(
    email: string,
    role: UserRole,
    tab: string,
    fromDate?: string,
    toDate?: string,
    filters?: ReportFilters,
  ): Promise<{ buffer: Buffer; fileName: string }> {
    const { fileBaseName, sheets, periodLabel } =
      await this.getReportExportSheets(
        email,
        role,
        tab,
        fromDate,
        toDate,
        filters,
      );
    const title = `${sheets[0]?.name ?? "Report"} Report`;
    const buffer = await buildPdfBuffer(title, periodLabel, sheets);

    return {
      buffer,
      fileName: `${fileBaseName}.pdf`,
    };
  }

  static async getEmployeeTimesheetDetail(
    email: string,
    role: UserRole,
    empId: string,
    fromDate?: string,
    toDate?: string,
  ) {
    const accessibleEmployees = await AccessService.getReportScopeEmployees(
      email,
      role,
    );
    const employee = accessibleEmployees.find(
      (item) => item.employeeId === empId,
    );

    if (!employee?.employeeId) {
      throw new Error("Employee not found or access denied.");
    }

    const range = getDefaultDateRange(fromDate, toDate);
    const officialEmail = employee.officialEmailId?.trim();
    const hoursByEmail = await teamReportsRepository.getTimesheetHoursByEmail(
      officialEmail ? [officialEmail] : [],
      range.from,
      range.to,
    );
    const stats = officialEmail
      ? hoursByEmail.get(officialEmail.toLowerCase()) ?? {
        hours: 0,
        hasEntry: false,
      }
      : { hours: 0, hasEntry: false };
    const expectedHoursMap = await getExpectedHoursMap([employee], range.from, range.to);
    const expectedHours = expectedHoursMap.get(officialEmail?.toLowerCase() ?? "") ?? 0;

    const days: Array<{
      date: string;
      totalHours: number;
      tasks: Array<{ timeSlot: string; task: string; taskType: string }>;
    }> = [];

    if (officialEmail) {
      const user = await teamReportsRepository.findUserByEmail(officialEmail);

      if (user) {
        const entries = await teamReportsRepository.findTimesheetsForUserInRange(
          user.id,
          range.from,
          range.to,
        );

        for (const entry of entries) {
          days.push({
            date: entry.date,
            totalHours: entry.totalHours,
            tasks: entry.slots
              .filter((slot) => slot.task?.trim())
              .map((slot) => ({
                timeSlot: slot.timeSlot,
                title: slot.title || slot.taskType || "—",
                task: slot.task,
                taskType: slot.taskType || "—",
              })),
          });
        }
      }
    }

    return {
      employee: {
        empId: employee.employeeId || "—",
        name: employee.fullName || "—",
        department: employee.department || "—",
        manager: employee.directManagerName || "—",
        email: officialEmail || "—",
      },
      summary: {
        totalHours: stats.hours,
        expectedHours,
        utilization:
          expectedHours > 0
            ? parseFloat(((stats.hours / expectedHours) * 100).toFixed(1))
            : 0,
        status: (stats.hasEntry && stats.hours > 0) ? ("Submitted" as const) : ("Pending" as const),
      },
      days,
    };
  }

  /** Daily compliance, weekday rhythm, and task-type mix from real timesheet slots. */
  static async getWorkforcePulse(
    email: string,
    role: UserRole,
    fromDate?: string,
    toDate?: string,
    filters?: ReportFilters,
  ): Promise<WorkforcePulseResult> {
    const range = getDefaultDateRange(fromDate, toDate);
    const cacheKey = `report_pulse_v2:${email.toLowerCase()}:${role}:${range.from}:${range.to}:${JSON.stringify(filters || {})}`;
    const cached = await RedisService.get(cacheKey);
    if (cached) {
      try {
        return JSON.parse(cached);
      } catch {}
    }

    const dayLabels = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

    const emptyResult = (employeesInScope = 0): WorkforcePulseResult => ({
      employeesInScope,
      fromDate: range.from,
      toDate: range.to,
      summary: {
        avgDailyCompliance: 0,
        peakDayOfWeek: "—",
        dominantTaskType: "—",
        totalLoggedHours: 0,
      },
      dailyActivity: [],
      byDayOfWeek: [1, 2, 3, 4, 5, 6, 0].map((dow) => ({
        day: dayLabels[dow],
        hours: 0,
        entryCount: 0,
      })),
      byTaskType: [],
      byHour: [],
    });

    if (role === UserRole.EMPLOYEE && !AccessService.isAdminEmail(email)) {
      return emptyResult();
    }

    const employees = await AccessService.getAccessibleEmployees(email, role);
    const filteredEmployees = filterEmployeesByReportFilters(
      employees,
      filters ?? DEFAULT_REPORT_FILTERS,
    );
    const normalizedEmails = filteredEmployees
      .map((employee) => employee.officialEmailId?.trim().toLowerCase())
      .filter(Boolean) as string[];
    const employeesInScope = filteredEmployees.length;

    if (normalizedEmails.length === 0) {
      return emptyResult(employeesInScope);
    }

    const dailyStats = new Map<string, { submittedCount: number; totalHours: number }>();
    let cursor = parseDate(range.from);
    const endDate = parseDate(range.to);
    while (cursor <= endDate) {
      dailyStats.set(formatDate(cursor), { submittedCount: 0, totalHours: 0 });
      cursor = addDays(cursor, 1);
    }

    const dowStats = new Map<number, { hours: number; entryCount: number }>();
    const taskStats = new Map<string, { hours: number; slotCount: number }>();
    const hourStats = new Map<number, { hours: number; slotCount: number }>();
    const isSingleDay = range.from === range.to;
    let totalLoggedHours = 0;

    const { dailyRows, entries } = await teamReportsRepository.getWorkforcePulseData(
      normalizedEmails,
      range.from,
      range.to,
    );

    for (const row of dailyRows) {
      const dateKey =
        typeof row.date === "string"
          ? row.date.split("T")[0]
          : formatDate(new Date(row.date));
      const existing = dailyStats.get(dateKey);
      if (!existing) continue;
      existing.submittedCount += Number(row.submittedCount);
      existing.totalHours += Number(row.totalHours);
    }

    for (const entry of entries) {
      totalLoggedHours += entry.totalHours;
      const dow = parseDate(entry.date).getDay();
      const dowEntry = dowStats.get(dow) ?? { hours: 0, entryCount: 0 };
      dowEntry.hours += entry.totalHours;
      dowEntry.entryCount += 1;
      dowStats.set(dow, dowEntry);

      for (const slot of entry.slots) {
        if (!slot.timeSlot?.trim()) continue;
        const taskType = inferTaskCategory(slot.task, slot.taskType);
        const hours = calculateSlotHours(slot.timeSlot) ?? 0;
        const stats = taskStats.get(taskType) ?? { hours: 0, slotCount: 0 };
        stats.hours += hours;
        stats.slotCount += 1;
        taskStats.set(taskType, stats);

        if (isSingleDay && slot.timeSlot) {
          distributeSlotToHourlyBuckets(hourStats, slot.timeSlot);
        }
      }
    }

    const dailyActivity = [...dailyStats.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, stats]) => ({
        date,
        submittedCount: stats.submittedCount,
        totalHours: stats.totalHours,
        rate:
          employeesInScope > 0
            ? parseFloat(
              ((stats.submittedCount / employeesInScope) * 100).toFixed(1),
            )
            : 0,
      }));

    const avgDailyCompliance =
      dailyActivity.length > 0
        ? parseFloat(
          (
            dailyActivity.reduce((sum, day) => sum + day.rate, 0) /
            dailyActivity.length
          ).toFixed(1),
        )
        : 0;

    const byDayOfWeek = [1, 2, 3, 4, 5, 6, 0].map((dow) => ({
      day: dayLabels[dow],
      hours: (dowStats.get(dow)?.hours ?? 0),
      entryCount: dowStats.get(dow)?.entryCount ?? 0,
    }));

    const peakDayOfWeek =
      byDayOfWeek.reduce(
        (best, current) => (current.hours > best.hours ? current : best),
        byDayOfWeek[0],
      )?.day ?? "—";

    const taskTotalHours = [...taskStats.values()].reduce(
      (sum, stats) => sum + stats.hours,
      0,
    );
    const byTaskType = [...taskStats.entries()]
      .map(([taskType, stats]) => ({
        taskType,
        hours: stats.hours,
        slotCount: stats.slotCount,
        pct:
          taskTotalHours > 0
            ? parseFloat(((stats.hours / taskTotalHours) * 100).toFixed(1))
            : 0,
      }))
      .sort((a, b) => b.hours - a.hours);

    const byHour = isSingleDay ? buildHourlySeries(hourStats) : [];

    const deptRows = await this.getDepartmentWiseReport(
      email,
      role,
      fromDate,
      toDate,
      filters,
    );
    const mgrRows = await this.getManagerWiseReport(
      email,
      role,
      fromDate,
      toDate,
      filters,
    );

    const departmentUtilization: DepartmentUtilizationItem[] = deptRows
      .map((d) => ({
        department: d.department,
        totalHours: d.totalHours,
        headcount: d.headcount,
        avgUtilization: d.avgUtilization,
      }))
      .sort((a, b) => b.avgUtilization - a.avgUtilization || b.totalHours - a.totalHours);

    const activeDepartments = departmentUtilization.filter(
      (d) => d.totalHours > 0 || d.avgUtilization > 0,
    ).length;

    const managerCompliance: ManagerComplianceItem[] = mgrRows.map((m) => {
      const pct = Math.min(100, Math.max(0, m.avgUtilization));
      let statusBand: "on_time" | "partial" | "lagging" = "lagging";
      if (pct >= 90) statusBand = "on_time";
      else if (pct >= 70) statusBand = "partial";

      return {
        managerName: m.managerName,
        department: m.department,
        teamSize: m.teamSize,
        totalHours: m.totalHours,
        compliancePercentage: pct,
        statusBand,
      };
    });

    const totalManagers = managerCompliance.length;
    const onTimeCount = managerCompliance.filter((m) => m.statusBand === "on_time").length;
    const partialCount = managerCompliance.filter((m) => m.statusBand === "partial").length;
    const laggingCount = managerCompliance.filter((m) => m.statusBand === "lagging").length;

    const managerComplianceSummary: ManagerComplianceSummary = {
      totalManagers,
      onTimeCount,
      onTimePct: totalManagers > 0 ? Math.round((onTimeCount / totalManagers) * 100) : 0,
      partialCount,
      partialPct: totalManagers > 0 ? Math.round((partialCount / totalManagers) * 100) : 0,
      laggingCount,
      laggingPct: totalManagers > 0 ? Math.round((laggingCount / totalManagers) * 100) : 0,
    };

    const result: WorkforcePulseResult = {
      employeesInScope,
      fromDate: range.from,
      toDate: range.to,
      summary: {
        avgDailyCompliance,
        peakDayOfWeek,
        dominantTaskType: byTaskType[0]?.taskType ?? "—",
        totalLoggedHours: totalLoggedHours,
      },
      dailyActivity,
      byDayOfWeek,
      distribution: byTaskType.map(t => ({
        category: t.taskType,
        hours: t.hours,
        percentage: t.pct,
        rate: t.pct,
      })),
      byTaskType,
      byHour,
      departmentUtilization,
      departmentSummary: {
        totalDepartments: departmentUtilization.length,
        activeDepartments,
      },
      managerCompliance,
      managerComplianceSummary,
    };

    await RedisService.setWithTTL(cacheKey, JSON.stringify(result), 180);
    return result;
  }
}

