import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
} from "typeorm";

export type WorkingDayScope = "department" | "weeklyOff";
export type WorkingDayTimingMode = "custom" | "saturday" | "weekday";

/**
 * Makes off days (weekly off or public holiday) working days for a group of employees, without
 * editing the master sheet. Only employees who are off on a listed date are affected.
 */
@Entity("working_day_override")
export class WorkingDayOverride {
  @PrimaryGeneratedColumn()
  id!: number;

  @Column()
  reason!: string;

  /** YYYY-MM-DD strings. */
  @Column({ type: "json" })
  dates!: string[];

  @Column({ type: "varchar", default: "department" })
  scope!: WorkingDayScope;

  @Column({ default: false })
  allDepartments!: boolean;

  @Column({ type: "json" })
  departments!: string[];

  /** Canonical weekly off values ("Sun, 2nd Sat") the entry applies to when scope is weeklyOff. */
  @Column({ type: "json" })
  weeklyOffGroups!: string[];

  @Column({ type: "varchar", default: "weekday" })
  timingMode!: WorkingDayTimingMode;

  /** "HH:MM - HH:MM", only for custom timing. */
  @Column({ type: "varchar", nullable: true })
  customTiming?: string | null;

  @Column({ type: "varchar", nullable: true })
  createdBy?: string | null;

  @CreateDateColumn()
  createdAt!: Date;

  @UpdateDateColumn()
  updatedAt!: Date;
}
