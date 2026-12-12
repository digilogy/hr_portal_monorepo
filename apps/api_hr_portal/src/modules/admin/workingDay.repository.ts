import { AppDataSource, WorkingDayOverride } from "@hr-portal/database";
import { RedisService } from "@hr-portal/auth";

const orm = AppDataSource.getRepository(WorkingDayOverride);

/** Profiles are cached for a few minutes and carry the working days, so drop them on any change. */
async function dropProfileCache(): Promise<void> {
  await RedisService.deletePattern("profile_v2:*");
}

export class WorkingDayRepository {
  findAll(): Promise<WorkingDayOverride[]> {
    return orm.find({ order: { id: "DESC" } });
  }

  async create(data: Partial<WorkingDayOverride>): Promise<WorkingDayOverride> {
    const saved = await orm.save(orm.create(data));
    await dropProfileCache();
    return saved;
  }

  async update(id: number, data: Partial<WorkingDayOverride>): Promise<WorkingDayOverride | null> {
    const existing = await orm.findOneBy({ id });
    if (!existing) return null;
    const saved = await orm.save(Object.assign(existing, data));
    await dropProfileCache();
    return saved;
  }

  async delete(id: number): Promise<boolean> {
    const result = await orm.delete(id);
    await dropProfileCache();
    return (result.affected ?? 0) > 0;
  }
}

export const workingDayRepository = new WorkingDayRepository();
