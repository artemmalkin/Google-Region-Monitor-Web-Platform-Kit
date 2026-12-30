import type { PrismaClient } from "@prisma/client";
import { profileLock } from "./access";
import { GenerationError, prepareGeneration } from "./generation";
import {
  nextSchedule,
  scheduledGenerationOptions,
  scheduleOptions,
  scheduleWindow,
} from "./schedule-rules";
import { enqueueProfile, taskLock } from "./tasks";

export const globalScheduleId = "global";
export const profileScheduleId = (id: string) => "profile:" + id;
export const supplementalScheduleId = (id: string) => "supplement:" + id;

export async function scheduleDueProfiles(db: PrismaClient, now = new Date()) {
  const due = {
    policy: "CUSTOM" as const,
    nextRunAt: { lte: now },
    OR: [{ profileId: null }, { profile: { deletedAt: null } }],
  };
  if (
    !(await db.profileSchedule.findFirst({ where: due, select: { id: true } }))
  )
    return 0;

  return db.$transaction(
    async (tx) => {
      await profileLock(tx);
      await taskLock(tx);

      const schedules = await tx.profileSchedule.findMany({
        where: due,
        orderBy: [{ nextRunAt: "asc" }, { id: "asc" }],
        take: 10,
      });
      let count = 0;
      for (const schedule of schedules) {
        const scheduledAt = schedule.nextRunAt;
        if (!scheduledAt) continue;
        const nextRunAt = nextSchedule(schedule, now, scheduledAt);
        const options = scheduleOptions.safeParse(schedule.settings);
        const profiles = await tx.profile.findMany({
          where: schedule.profileId
            ? { id: schedule.profileId, isActive: true }
            : {
                isActive: true,
                profileType: "STANDARD",
                schedules: {
                  none: { supplemental: false, policy: { not: "INHERIT" } },
                },
              },
          select: { id: true, currentRevision: true },
          orderBy: { id: "asc" },
        });

        let lastError: string | null = options.success
          ? null
          : "INVALID_SCHEDULE_SETTINGS";
        // A late worker creates at most one catch-up run for this schedule.
        // Expired schedules advance to no further runs without creating new work.
        const inWindow = scheduleWindow(schedule)(now);
        if (!inWindow) lastError = "MISSED_WINDOW";
        if (
          options.success &&
          inWindow &&
          (!schedule.activeUntil || now < schedule.activeUntil)
        ) {
          const requested = scheduledGenerationOptions(
            options.data,
            now,
            schedule.timezone,
          );
          for (const profile of profiles) {
            const slot = {
              scheduleId: schedule.id,
              profileId: profile.id,
              scheduledAt,
            };
            if (
              await tx.scheduleRun.findUnique({
                where: { scheduleId_profileId_scheduledAt: slot },
              })
            )
              continue;
            const revision = await tx.profileRevision.findUnique({
              where: {
                profileId_revision: {
                  profileId: profile.id,
                  revision: profile.currentRevision,
                },
              },
              select: { configJson: true },
            });
            try {
              if (!revision) throw new GenerationError("INVALID_PROFILE");
              if (
                schedule.supplemental &&
                requested.queryIndexes &&
                options.data.profileRevision !== profile.currentRevision
              ) {
                const previous =
                  options.data.profileRevision &&
                  (await tx.profileRevision.findUnique({
                    where: {
                      profileId_revision: {
                        profileId: profile.id,
                        revision: options.data.profileRevision,
                      },
                    },
                    select: { configJson: true },
                  }));
                try {
                  if (
                    !previous ||
                    JSON.stringify(
                      prepareGeneration(previous.configJson, requested).queries,
                    ) !==
                      JSON.stringify(
                        prepareGeneration(revision.configJson, requested)
                          .queries,
                      )
                  )
                    throw new GenerationError("PROFILE_QUERIES_CHANGED");
                } catch (error) {
                  if (!(error instanceof GenerationError)) throw error;
                  throw new GenerationError("PROFILE_QUERIES_CHANGED");
                }
              }
              const result = await enqueueProfile(tx, {
                supplemental: schedule.supplemental,
                profileId: profile.id,
                profileRevision: profile.currentRevision,
                profileConfig: revision.configJson,
                options: requested,
                priority: 10,
                now,
              });
              await tx.scheduleRun.create({
                data: { ...slot, taskId: result.task.id },
              });
              if (result.task.startedAt) {
                await tx.profileSchedule.updateMany({
                  where: {
                    id: schedule.id,
                    OR: [
                      { lastStartedAt: null },
                      { lastStartedAt: { lt: result.task.startedAt } },
                    ],
                  },
                  data: { lastStartedAt: result.task.startedAt },
                });
              }
              count++;
            } catch (error) {
              if (!(error instanceof GenerationError)) throw error;
              await tx.scheduleRun.create({
                data: { ...slot, errorCode: error.code },
              });
              lastError = error.code;
            }
          }
          if (schedule.profileId && !profiles.length)
            lastError = "PROFILE_INACTIVE";
        }
        await tx.profileSchedule.update({
          where: { id: schedule.id },
          data: { nextRunAt, lastRunAt: scheduledAt, lastError },
        });
      }
      return count;
    },
    { timeout: 15000 },
  );
}
