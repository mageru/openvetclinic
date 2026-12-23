import { clinicMessageContact, escapeHtml, messageLogo, messagePalette } from './message-presentation.js';
import type { DeliveryMessage } from './reminder-worker.js';

const font = 'Inter, -apple-system, BlinkMacSystemFont, Segoe UI, Arial, sans-serif';

export function appointmentMessageEmail(message: DeliveryMessage, env: NodeJS.ProcessEnv) {
  const { body, clinic, logo, kind, manage, unsubscribe, primary, sidebar, accent } = message;
  const image = messageLogo(logo)?.match(/^data:(image\/[a-z]+);base64,(.+)$/);
  const { main, onMain, header, onHeader, highlight } = messagePalette(primary, sidebar, accent);
  const contacts = Object.values(clinicMessageContact(env)).filter(item => item !== undefined);
  const subject = kind === 'recall' ? 'Preventive care reminder'
    : kind === 'confirmation' ? 'Appointment confirmation'
    : kind === 'pre_op' ? 'Pre-op instructions'
    : kind === 'fasting' ? 'Fasting reminder'
    : kind === 'waitlist' ? 'Earlier appointment offer'
    : kind === 'status_update' ? 'Patient status update'
    : kind === 'lab_followup' ? message.subject ?? 'Lab result follow-up'
    : kind === 'intake_invite' ? 'Pre-visit intake form'
    : kind === 'visit_survey' ? 'Post-visit survey'
    : kind === 'marketing' ? message.subject ?? 'Clinic news' : 'Appointment reminder';
  const action = kind === 'intake_invite' ? 'Open intake form' :
    kind === 'visit_survey' ? 'Open survey' : 'Manage your appointment';
  const unsubscribeLabel = kind === 'marketing' ? 'Unsubscribe from marketing emails' : 'Unsubscribe from appointment emails';
  const brand = escapeHtml(clinic);
  const text = [clinic, subject, body, manage && action + ': ' + manage,
    contacts.length && 'Need help? Contact ' + clinic + ': ' + contacts.map(({ label }) => label).join(' · '),
    unsubscribe && unsubscribeLabel + ': ' + unsubscribe].filter(Boolean).join('\n\n');
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(subject)}</title>
  </head><body style="margin:0;background:#f6f7f3;color:#192b23;font-family:${font}">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f6f7f3">
      <tr><td align="center" style="padding:24px 12px">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:580px;text-align:left">
          <tr><td bgcolor="${header}" style="background:${header};color:${onHeader};padding:20px 24px;border-radius:16px 16px 0 0;border-bottom:4px solid ${highlight}">
            <table role="presentation" cellspacing="0" cellpadding="0"><tr>
              ${image ? '<td style="padding-right:12px"><img src="cid:clinic-logo" alt="" width="44" style="display:block;width:44px;height:auto;max-height:44px;object-fit:contain;background:#ffffff;border-radius:8px"></td>' : ''}
              <td style="color:${onHeader};font-family:${font};font-size:18px;font-weight:bold;overflow-wrap:anywhere">${brand}</td>
            </tr></table>
          </td></tr>
          <tr><td bgcolor="#ffffff" style="background:#ffffff;padding:26px 24px;border:1px solid #dfe7de;border-top:0;border-radius:0 0 16px 16px;font-family:${font}">
            <div style="font-size:12px;letter-spacing:1.5px;text-transform:uppercase;font-weight:bold;color:#4e6157">${kind === 'marketing' ? 'Clinic news' : kind === 'recall' ? 'Preventive care' : 'Your visit'}</div>
            <h1 style="margin:8px 0 14px;color:#192b23;font-size:27px;line-height:1.2">${escapeHtml(subject)}</h1>
            <p style="margin:0;color:#344a3e;font-size:16px;line-height:1.55;overflow-wrap:anywhere">${escapeHtml(body).replace(/\r?\n/g, '<br>')}</p>
            ${manage ? `<table role="presentation" cellspacing="0" cellpadding="0" style="margin-top:22px"><tr>
              <td bgcolor="${main}" style="background:${main};border-radius:8px;border:1px solid #687972;mso-padding-alt:14px 18px">
                <a href="${escapeHtml(manage)}" target="_blank" rel="noopener noreferrer" style="display:block;padding:14px 18px;color:${onMain};font-family:${font};font-size:16px;line-height:20px;font-weight:bold;text-align:center;text-decoration:none;mso-padding-alt:0">${action}</a>
              </td></tr></table>` : ''}
          </td></tr>
          <tr><td style="padding:16px 12px;color:#4e6157;font-family:${font};font-size:14px;line-height:1.55;overflow-wrap:anywhere">
            <strong>Need help?</strong> Contact ${brand}.
            ${contacts.map(({ href, label }) => '<br><a href="' + escapeHtml(href) + '" style="color:#192b23;text-decoration:underline">' + escapeHtml(label) + '</a>').join('')}
            ${unsubscribe ? '<br><a href="' + escapeHtml(unsubscribe) + '" target="_blank" rel="noopener noreferrer" style="color:#344a3e;text-decoration:underline">' + unsubscribeLabel + '</a>' : ''}
          </td></tr>
        </table>
      </td></tr>
    </table>
  </body></html>`;
  return { subject, text, html, ...(image ? {
    attachments: [{ cid: 'clinic-logo', contentType: image[1], content: Buffer.from(image[2], 'base64') }],
  } : {}) };
}
