import nodemailer from 'nodemailer';
import { DeliveryFailure, type ReminderProviders } from './reminder-worker.js';

export function reminderProviders(env: NodeJS.ProcessEnv): ReminderProviders {
  const providers: ReminderProviders = {
    email: async ({ id }) => { console.info('Simulated email appointment reminder:', id); },
    sms: async ({ id }) => { console.info('Simulated SMS appointment reminder:', id); },
  };
  const sender = env.REMINDER_EMAIL_FROM;
  if (env.REMINDER_SMTP_URL || sender) {
    if (!env.REMINDER_SMTP_URL || !sender) throw new Error('Set REMINDER_SMTP_URL and REMINDER_EMAIL_FROM together.');
    const url = new URL(env.REMINDER_SMTP_URL);
    const secure = url.protocol === 'smtps:';
    if (!secure && url.protocol !== 'smtp:') throw new Error('Use smtp: or smtps: for REMINDER_SMTP_URL.');
    const smtp = nodemailer.createTransport({
      host: url.hostname,
      port: Number(url.port || (secure ? 465 : 587)),
      secure,
      requireTLS: !secure && !['localhost', '127.0.0.1'].includes(url.hostname),
      auth: url.username ? { user: decodeURIComponent(url.username), pass: decodeURIComponent(url.password) } : undefined,
      connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 15000,
      disableFileAccess: true, disableUrlAccess: true,
    });
    providers.email = async ({ id, to, body, clinic, logo }) => {
      const image = logo?.match(/^data:(image\/(?:png|jpeg|webp));base64,([\w+/=]+)$/);
      try {
        const delivery = await smtp.sendMail({
          from: { name: clinic, address: sender }, to, subject: 'Appointment reminder', text: body,
          messageId: `<${id}@${sender.split('@').at(-1)}>`,
          ...(image ? {
            html: '<img src="cid:clinic-logo" alt="" width="96"><p style="white-space:pre-line">' +
              body.replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]!) + '</p>',
            attachments: [{ cid: 'clinic-logo', contentType: image[1], content: Buffer.from(image[2], 'base64') }],
          } : {}),
        });
        if (!delivery.accepted.length) throw new DeliveryFailure('Email provider did not accept the message');
      } catch (error) {
        if (error instanceof DeliveryFailure) throw error;
        const { responseCode } = error as { responseCode?: number };
        if (responseCode && responseCode < 500 && responseCode >= 400) {
          throw new DeliveryFailure('Email provider temporarily rejected the message', true);
        }
        throw new DeliveryFailure(responseCode ? 'Email provider rejected the message' : 'Email delivery outcome unknown');
      }
    };
  }

  const { TWILIO_ACCOUNT_SID: account, TWILIO_AUTH_TOKEN: token, TWILIO_FROM_NUMBER: from } = env;
  if (account || token || from) {
    if (!account || !token || !from || !/^AC[0-9a-fA-F]{32}$/.test(account) || !/^[+][1-9][0-9]{7,14}$/.test(from)) {
      throw new Error('Set a valid TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN and TWILIO_FROM_NUMBER.');
    }
    providers.sms = async ({ to, body }) => {
      const response = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${account}/Messages.json`, {
        method: 'POST',
        headers: { authorization: 'Basic ' + Buffer.from(account + ':' + token).toString('base64') },
        body: new URLSearchParams({ From: from, To: to, Body: body }),
        signal: AbortSignal.timeout(15000),
      }).catch(() => { throw new DeliveryFailure('SMS delivery outcome unknown'); });
      await response.body?.cancel();
      if (response.status === 429) throw new DeliveryFailure('SMS provider rate limited the message', true);
      if (!response.ok) throw new DeliveryFailure(response.status >= 500 ? 'SMS delivery outcome unknown' : 'SMS provider rejected the message');
    };
  }
  return providers;
}
