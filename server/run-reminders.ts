import { setTimeout as delay } from 'node:timers/promises';
import { pool } from './db.js';
import { reminderProviders, reportEmailProvider } from './reminder-providers.js';
import { deliverNext } from './reminder-worker.js';
import { deliverNextReport } from './report-worker.js';

const providers = reminderProviders(process.env);
const reportEmail = reportEmailProvider(process.env);
let running = true;
process.once('SIGTERM', () => { running = false; });
process.once('SIGINT', () => { running = false; });
console.info('Appointment reminder worker started');
try {
  while (running) {
    let sentReport = false;
    if (reportEmail) {
      try {
        sentReport = await deliverNextReport(reportEmail);
      } catch {
        console.error('Report email worker could not process the queue.');
      }
    }
    try {
      if (await deliverNext(providers)) continue;
    } catch {
      console.error('Appointment reminder worker could not process the queue.');
    }
    if (running && !sentReport) await delay(1000);
  }
} finally {
  await pool.end();
}
