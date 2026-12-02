// =============================================================
// Cron Scheduler
//
// Runs once a minute. Each job fires at most once per day on the
// minute it's configured for (IST). Idempotent — a `lastRunDate`
// flag prevents double-firing inside the same minute window.
//
// All times are Asia/Kolkata wall-clock.
//
// Jobs:
//   09:00 IST Mon    → weekly report to Slack
//   21:00 IST daily  → daily report to Slack
//   02:00 IST daily  → reconcile yesterday's bookings vs optimizer
//   03:00 IST daily  → export new JSONL rows to Google Sheets
// =============================================================

import { runNightlyReconciliation } from './reconcile-nightly.js';
import { runNightlySheetExport } from './sheet-export.js';

interface JobConfig {
  name: string;
  istHour: number;
  istMinute: number;
  istDayOfWeek?: number; // 0 = Sunday ... 1 = Monday
  run: () => Promise<void>;
}

const lastRun = new Map<string, string>(); // name → YYYY-MM-DD in IST

function istParts(now: Date): { date: string; hour: number; minute: number; day: number } {
  const ist = new Date(now.toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }));
  return {
    date: ist.toLocaleDateString('en-CA'),
    hour: ist.getHours(),
    minute: ist.getMinutes(),
    day: ist.getDay(),
  };
}

export function startScheduler(): void {
  const jobs: JobConfig[] = [
    {
      name: 'daily-report',
      istHour: 21,
      istMinute: 0,
      run: async () => {
        const { sendDailyReport } = await import('../services/daily-report.js');
        const { slackSent } = await sendDailyReport();
        console.log(`[cron] daily-report: slack=${slackSent}`);
      },
    },
    {
      name: 'weekly-report',
      istHour: 9,
      istMinute: 0,
      istDayOfWeek: 1, // Monday
      run: async () => {
        const { sendWeeklyReport } = await import('../services/weekly-report.js');
        const { slackSent } = await sendWeeklyReport();
        console.log(`[cron] weekly-report: slack=${slackSent}`);
      },
    },
    {
      name: 'reconcile-nightly',
      istHour: 2,
      istMinute: 0,
      run: async () => {
        const summary = await runNightlyReconciliation();
        console.log(`[cron] reconcile-nightly: reconciled=${summary.reconciled} avgMatch=${summary.avgMatchRate}%`);
      },
    },
    {
      name: 'sheet-export',
      istHour: 3,
      istMinute: 0,
      run: async () => {
        const summary = await runNightlySheetExport();
        console.log(`[cron] sheet-export: events=${summary.eventsExported} optimize=${summary.optimizationsExported} recon=${summary.reconciliationsExported}`);
      },
    },
  ];

  setInterval(async () => {
    const now = new Date();
    const { date, hour, minute, day } = istParts(now);

    for (const job of jobs) {
      if (job.istHour !== hour) continue;
      if (job.istMinute !== minute) continue;
      if (job.istDayOfWeek !== undefined && job.istDayOfWeek !== day) continue;
      if (lastRun.get(job.name) === date) continue;

      lastRun.set(job.name, date);
      try {
        await job.run();
      } catch (err: any) {
        console.error(`[cron] ${job.name} failed:`, err.message);
      }
    }
  }, 60 * 1000);

  console.log('[cron] Scheduler started: daily-report@21:00, weekly-report@Mon 09:00, reconcile-nightly@02:00, sheet-export@03:00 (IST)');
}
