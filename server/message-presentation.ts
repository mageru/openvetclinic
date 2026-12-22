import { DEFAULT_BRANDING, HEX_COLOR_RE, LOGO_DATA_URL_RE } from '../shared/branding.js';

export function escapeHtml(text: string) {
  return text.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
}

function ink(background: string) {
  const channels = background.slice(1).match(/../g)!.map(hex => {
    const c = parseInt(hex, 16) / 255;
    return c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4;
  });
  const luminance = .2126 * channels[0] + .7152 * channels[1] + .0722 * channels[2];
  return luminance > .179 ? '#000000' : '#ffffff';
}

export function messagePalette(primary?: string | null, sidebar?: string | null, accent?: string | null) {
  const safe = (color: string | null | undefined, fallback: string) => color && HEX_COLOR_RE.test(color) ? color : fallback;
  const main = safe(primary, DEFAULT_BRANDING.primary_color);
  const header = safe(sidebar, DEFAULT_BRANDING.sidebar_color);
  const highlight = safe(accent, DEFAULT_BRANDING.accent_color);
  return { main, onMain: ink(main), header, onHeader: ink(header), highlight };
}

export function messageLogo(logo: string | null) {
  if (logo && LOGO_DATA_URL_RE.test(logo)) return logo;
}

export function clinicMessageContact(env = process.env) {
  const phone = env.APPOINTMENT_CLINIC_PHONE?.trim();
  const email = env.APPOINTMENT_CLINIC_EMAIL?.trim();
  const number = phone?.replace(/[ .()-]/g, '');
  return {
    phone: phone && number && /^\+?[0-9]{7,15}$/.test(number) ? { label: phone, href: 'tel:' + number } : undefined,
    email: email && /^[\w.+-]+@[a-z\d.-]+\.[a-z]{2,}$/i.test(email) ? { label: email, href: 'mailto:' + email } : undefined,
  };
}
