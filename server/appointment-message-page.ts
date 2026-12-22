import { randomBytes } from 'node:crypto';
import type { Response } from 'express';
import { loadBranding } from './admin.js';
import { clinicMessageContact, escapeHtml, messageLogo, messagePalette } from './message-presentation.js';

export interface AppointmentSummary {
  patient: string;
  starts_at: Date;
  time_zone: string;
}

type Page = 'manage' | 'confirmed' | 'cancelled' | 'unsubscribe' | 'unsubscribed' | 'appointment-expired' | 'unsubscribe-expired' | 'invalid-action';
const pages = {
  manage: ['Manage your appointment', 'Confirm that you’re coming or cancel if your plans have changed.'],
  confirmed: ['Appointment confirmed.', 'Thank you for confirming. We look forward to seeing you and your pet.'],
  cancelled: ['Appointment cancelled.', 'You don’t need to do anything else. Contact the clinic if you’d like to book another visit.'],
  unsubscribe: ['Unsubscribe from appointment emails', 'Stop email confirmations and reminders from this clinic. This won’t cancel an appointment or change your text message preferences.'],
  unsubscribed: ['You’re unsubscribed.', 'You’ll no longer receive appointment confirmations or reminders by email. Your appointments are unchanged.'],
  'appointment-expired': ['This appointment link is no longer available.', 'The link may have expired or the appointment may have changed. Use the link in your latest message or contact the clinic.'],
  'unsubscribe-expired': ['This unsubscribe link is no longer available.', 'Use the unsubscribe link in a more recent appointment email or contact the clinic to update your preferences.'],
  'invalid-action': ['Choose an appointment action.', 'Go back to choose Confirm appointment or Cancel appointment.'],
} satisfies Record<Page, readonly [string, string]>;

const actions = {
  manage: '<button class="msg-primary" name="action" value="confirm">Confirm appointment</button><button class="msg-secondary" name="action" value="cancel">Cancel appointment</button>',
  unsubscribe: '<button class="msg-primary">Unsubscribe from emails</button>',
};

export async function appointmentMessagePage(res: Response, status: number, page: Page, appointment?: AppointmentSummary) {
  const branding = await loadBranding();
  const clinic = escapeHtml(branding.clinic_name);
  const logo = messageLogo(branding.logo_data_url);
  const colors = messagePalette(branding.primary_color, branding.sidebar_color, branding.accent_color);
  const { phone, email } = clinicMessageContact();
  const contact = [phone, email].flatMap(item => item
    ? ['<a href="' + escapeHtml(item.href) + '">' + escapeHtml(item.label) + '</a>'] : []);
  const [title, description] = pages[page];
  const form = page === 'manage' || page === 'unsubscribe' ? '<form method="post">' + actions[page] + '</form>' : '';
  const nonce = randomBytes(16).toString('base64');
  const dateOptions = { timeZone: appointment?.time_zone };
  const summary = appointment ? `
    <section class="msg-summary" aria-labelledby="visit-heading">
      <h2 id="visit-heading">Appointment details</h2>
      <dl>
        <div><dt>Patient</dt><dd>${escapeHtml(appointment.patient)}</dd></div>
        <div><dt>When</dt><dd><time datetime="${appointment.starts_at.toISOString()}">${escapeHtml(
          new Intl.DateTimeFormat('en-US', { ...dateOptions, dateStyle: 'full' }).format(appointment.starts_at)
        )}<br>${escapeHtml(new Intl.DateTimeFormat('en-US', {
          ...dateOptions, hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
        }).format(appointment.starts_at))}</time></dd></div>
      </dl>
    </section>` : '';
  res.set({
    'Content-Security-Policy': `default-src 'none'; style-src 'self' 'nonce-${nonce}'; img-src data:; frame-ancestors 'none'; form-action 'self'; base-uri 'none'`,
    'Referrer-Policy': 'no-referrer',
  });
  const eyebrow = page === 'confirmed' || page === 'cancelled' ? 'Appointment updated'
    : page === 'unsubscribe' || page === 'unsubscribed' || page === 'unsubscribe-expired' ? 'Email preferences'
    : status >= 400 ? 'Link help' : 'Your visit';
  res.status(status).type('html').send(`<!doctype html><html lang="en"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>${title} | ${clinic}</title><link rel="stylesheet" href="/appointment-message.css">
    <style nonce="${nonce}">:root{--main:${colors.main};--on-main:${colors.onMain};--header:${colors.header};--on-header:${colors.onHeader};--highlight:${colors.highlight}}</style>
  </head><body>
    <div class="msg-shell">
      <header class="msg-brand">
        <span class="msg-logo">${logo ? '<img src="' + escapeHtml(logo) + '" alt="">' :
          '<span aria-hidden="true">' + escapeHtml(Array.from(branding.clinic_name.trim())[0] ?? '+') + '</span>'}</span>
        <div><strong>${clinic}</strong><span>${escapeHtml(branding.location_name)}</span></div>
      </header>
      <main class="msg-card">
        <p class="msg-kicker">${eyebrow}</p>
        <h1>${title}</h1>
        <p class="msg-intro">${description}</p>
        ${summary}${form}
      </main>
      <footer class="msg-contact">
        <span><strong>Need help?</strong> Contact ${clinic}.</span>
        ${contact.length ? '<div>' + contact.join('') + '</div>' : ''}
      </footer>
    </div>
  </body></html>`);
}
