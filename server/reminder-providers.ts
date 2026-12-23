import nodemailer from 'nodemailer';
import { appointmentMessageEmail } from './appointment-message-email.js';
import { messagePath, publicMessageOrigin } from './appointment-message-links.js';
import { DeliveryFailure, type ReminderProviders } from './reminder-worker.js';
import type { ReportEmail } from './report-worker.js';

function configuredEmail(env: NodeJS.ProcessEnv) {
  const sender = env.REMINDER_EMAIL_FROM;
  if (!env.REMINDER_SMTP_URL && !sender) return;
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
  return { sender, smtp };
}

export function clinicalEmailProvider(env: NodeJS.ProcessEnv) {
  const email = configuredEmail(env);
  if (!email) return;
  return async ({ to, clinic, subject, text }: { to: string; clinic: string; subject: string; text: string }) => {
    const result = await email.smtp.sendMail({ from: { name: clinic, address: email.sender }, to, subject, text });
    if (!result.accepted.length) throw new Error('Email provider did not accept the message');
  };
}

export function statementEmailProvider(env: NodeJS.ProcessEnv) {
  const email = configuredEmail(env);
  if (!email) return;
  return async ({ to, clinic, filename, pdf }: { to: string; clinic: string; filename: string; pdf: Buffer }) => {
    const result = await email.smtp.sendMail({ from: { name: clinic, address: email.sender }, to: { name: '', address: to },
      subject: 'Your account statement', text: 'Your account statement is attached. Please contact the clinic with any questions.',
      attachments: [{ filename, content: pdf, contentType: 'application/pdf' }] });
    if (!result.accepted.length) throw new Error('Email provider did not accept the statement');
  };
}

export function reportEmailProvider(env: NodeJS.ProcessEnv): ReportEmail | undefined {
  const email = configuredEmail(env);
  if (!email) return;
  const { sender, smtp } = email;
  return async ({ to, clinic, subject, text, filename, csv }) => {
    const result = await smtp.sendMail({ from: { name: clinic, address: sender }, to, subject, text,
      attachments: [{ filename, content: csv, contentType: 'text/csv; charset=utf-8' }] });
    if (!result.accepted.length) throw new Error('Email provider did not accept the report');
  };
}

export function reminderProviders(env: NodeJS.ProcessEnv, simulate = true): ReminderProviders {
  const providers: ReminderProviders = {
    email: async ({ id, kind }) => {
      if (!simulate) throw new DeliveryFailure('Email is not configured');
      console.info('Simulated email delivery:', kind, id);
    },
    sms: async ({ id, kind }) => {
      if (!simulate) throw new DeliveryFailure('SMS is not configured');
      console.info('Simulated SMS delivery:', kind, id);
    },
  };
  const email = configuredEmail(env);
  if (email) {
    const { sender, smtp } = email;
    providers.email = async message => {
      const { id, to, clinic } = message;
      try {
        const delivery = await smtp.sendMail({
          from: { name: clinic, address: sender }, to,
          ...appointmentMessageEmail(message, env),
          messageId: `<${id}@${sender.split('@').at(-1)}>`,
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

  providers.sms = clinicalSmsProvider(env) ?? providers.sms;
  return providers;
}

export function clinicalSmsProvider(env: NodeJS.ProcessEnv): ReminderProviders['sms'] | undefined {
  const { TWILIO_ACCOUNT_SID: account, TWILIO_AUTH_TOKEN: token, TWILIO_FROM_NUMBER: from } = env;
  if (account || token || from) {
    if (!account || !token || !from || !/^AC[0-9a-fA-F]{32}$/.test(account) || !/^[+][1-9][0-9]{7,14}$/.test(from)) {
      throw new Error('Set a valid TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN and TWILIO_FROM_NUMBER.');
    }
    const origin = publicMessageOrigin(env);
    return async ({ id, to, body, kind, manage }) => {
      const form = new URLSearchParams({ From: from, To: to,
        Body: body + (manage ? (kind === 'intake_invite' ? '\nIntake form: ' :
          kind === 'visit_survey' ? '\nSurvey: ' : '\nManage: ') + manage : '') + '\nReply STOP to opt out.' });
      if (origin && ['confirmation', 'reminder', 'pre_op', 'fasting'].includes(kind)) {
        form.set('StatusCallback', origin + messagePath + '/twilio/status/' + id);
      }
      const response = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${account}/Messages.json`, {
        method: 'POST',
        headers: { authorization: 'Basic ' + Buffer.from(account + ':' + token).toString('base64') },
        body: form,
        signal: AbortSignal.timeout(15000),
      }).catch(() => { throw new DeliveryFailure('SMS delivery outcome unknown'); });
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status === 429) throw new DeliveryFailure('SMS provider rate limited the message', true);
        throw new DeliveryFailure(response.status >= 500 ? 'SMS delivery outcome unknown' : 'SMS provider rejected the message');
      }
      const result = await response.json().catch(() => null) as { sid?: string } | null;
      if (!result?.sid || !/^(?:SM|MM)[0-9a-fA-F]{32}$/.test(result.sid)) throw new DeliveryFailure('SMS delivery outcome unknown');
      return result.sid;
    };
  }
}
