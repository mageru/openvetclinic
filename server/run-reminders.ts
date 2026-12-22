import { setTimeout as delay } from 'node:timers/promises';
import { pool } from './db.js';
import { processRecalls } from './recall-delivery.js';
import { reminderProviders } from './reminder-providers.js';
import { deliverNext } from './reminder-worker.js';

const providers = reminderProviders(process.env);
let running = true;
let nextRecallCheck = 0;
process.once('SIGTERM', () => { running = false; });
process.once('SIGINT', () => { running = false; });
console.info('Appointment reminder worker started');
try {
  while (running) {
    if (Date.now() >= nextRecallCheck) {
      nextRecallCheck = Date.now() + 60000;
      try {
        await processRecalls(providers);
      } catch {
        console.error('Preventive care recall worker could not process due notices.');
      }
    }
    try {
      if (await deliverNext(providers)) continue;
    } catch {
      console.error('Appointment reminder worker could not process the queue.');
    }
    if (running) await delay(1000);
  }
} finally {
  await pool.end();
}
