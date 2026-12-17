import { z } from "zod";

// Excel allows 32,767 characters in a cell; stay under it.
export const MAX_TASK_LENGTH = 30000;

const text = (field: string) =>
  z
    .string({ invalid_type_error: `${field} must be text` })
    .max(MAX_TASK_LENGTH, `${field} cannot exceed ${MAX_TASK_LENGTH} characters`);

const slotSchema = z.object({
  key: z.string().optional(),
  timeSlot: z
    .string({ invalid_type_error: "Time slot must be text" })
    .refine((value) => value.trim().length > 0, "Time slot is required"),
  title: text("Title").optional(),
  task: text("Task description").refine(
    (value) => value.trim().length > 0,
    "Task description is required",
  ),
  taskType: text("Task type").optional(),
  isLunch: z.boolean().optional(),
});

export const saveDaySchema = z.object({
  date: z.string().refine((value) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    // Round-trip to reject dates that don't exist, such as 2026-02-31.
    const parsed = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
  }, "Date must be a valid date in YYYY-MM-DD format"),
  slots: z.array(slotSchema),
});
