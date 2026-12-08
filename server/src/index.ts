import { createApp } from "./app";
import { istDate, sendCallSummary } from "./reporting/call-summary";
import { purgeExpiredRecordings, retentionDays } from "./retention/recordings";
import { purgeExpiredAnalyticsCache } from "./data/analytics";
import { purgeExpiredActivity } from "./retention/activity";
import { purgeStaleAttachments } from "./retention/attachments";
import { createNotificationsRepository } from "./data/notifications";
import { processDueScheduledActions } from "./modules/scheduler";
import { evaluateAutomationRules } from "./modules/automation";
import { jobKeys } from "./settings/fields";
import { readJob, writeJob } from "./settings/jobs";
import { applySettings, loadSettings } from "./settings/service";
import { retryPendingRecordings } from "./voice/recording";

import type { Env } from "./env";

const app = createApp();

export default {
  fetch: app.fetch,
  async scheduled(controller: ScheduledController, deployment: Env) {
    // Two cron schedules share this handler: "*/5 * * * *" runs only the scheduler/automation jobs below (they
    // need a tight polling interval); "*/30 * * * *" keeps running every job that follows, unchanged, plus the
    // notifications retention purge (daily-gated, so either schedule works - it lives on the slower one).
    const env = applySettings(deployment, await loadSettings(deployment));
    const failures: unknown[] = [];
    if (controller.cron === "*/5 * * * *") {
      try {
        await processDueScheduledActions(env);
      } catch {
        failures.push(new Error("Scheduled action processing failed"));
      }
      try {
        await evaluateAutomationRules(env);
      } catch {
        failures.push(new Error("Automation rule evaluation failed"));
      }
      if (failures.length) throw failures[0];
      return;
    }
    // Independent jobs: one failing must not skip the other. Rethrow afterwards so Cron Events shows the failure.
    try {
      await sendCallSummary(controller.scheduledTime, env);
    } catch (error) {
      failures.push(error);
    }
    try {
      // Retention runs once per IST day, at the first tick after midnight; a failed run is retried on the next tick.
      const today = istDate(controller.scheduledTime);
      if (retentionDays(env) !== null && (await readJob<{ date?: unknown }>(env.DB, jobKeys.retentionLastRun))?.date !== today) {
        const result = await purgeExpiredRecordings(env);
        // Counts only: never object keys, employee or call details.
        if (result.status === "done") console.log(JSON.stringify({ job: "recording-retention", ...result }));
        await writeJob(env, jobKeys.retentionLastRun, { date: today });
      }
    } catch {
      failures.push(new Error("Recording retention failed"));
    }
    // Expired analytics copies are never read again; dropping them is best effort and never fails the run.
    await purgeExpiredAnalyticsCache(env.DB, new Date(controller.scheduledTime));
    try {
      // Abandoned chat uploads are removed once per IST day.
      const today = istDate(controller.scheduledTime);
      if ((await readJob<{ date?: unknown }>(env.DB, jobKeys.attachmentsLastRun))?.date !== today) {
        const removed = await purgeStaleAttachments(env);
        if (removed > 0) console.log(JSON.stringify({ job: "whatsapp-attachment-cleanup", removed }));
        await writeJob(env, jobKeys.attachmentsLastRun, { date: today });
      }
    } catch {
      failures.push(new Error("WhatsApp attachment cleanup failed"));
    }
    try {
      // Old activity log rows are removed once per IST day.
      const today = istDate(controller.scheduledTime);
      if ((await readJob<{ date?: unknown }>(env.DB, jobKeys.activityLastRun))?.date !== today) {
        const removed = await purgeExpiredActivity(env, new Date(controller.scheduledTime));
        if (removed > 0) console.log(JSON.stringify({ job: "activity-retention", removed }));
        await writeJob(env, jobKeys.activityLastRun, { date: today });
      }
    } catch {
      failures.push(new Error("Activity log retention failed"));
    }
    try {
      // Vendor recordings that could not be copied yet (a fresh one answers 404 for a minute) are retried for a week.
      const result = await retryPendingRecordings(env, new Date(controller.scheduledTime));
      if (result.tried > 0) console.log(JSON.stringify({ job: "voice-recording-copy", ...result }));
    } catch {
      failures.push(new Error("Voice recording copy failed"));
    }
    try {
      // Notifications older than 90 days are removed once per IST day.
      const today = istDate(controller.scheduledTime);
      if ((await readJob<{ date?: unknown }>(env.DB, jobKeys.notificationsLastRun))?.date !== today) {
        const removed = await createNotificationsRepository(env.DB).purgeOlderThan(90, new Date(controller.scheduledTime));
        if (removed > 0) console.log(JSON.stringify({ job: "notifications-retention", removed }));
        await writeJob(env, jobKeys.notificationsLastRun, { date: today });
      }
    } catch {
      failures.push(new Error("Notifications retention failed"));
    }
    if (failures.length) throw failures[0];
  },
};
