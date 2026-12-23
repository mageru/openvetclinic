export const THEME_PRESETS = {
  forest: {
    label: 'Forest Green',
    sidebar_color: '#15382d',
    primary_color: '#286348',
    accent_color: '#c8e0bb',
  },
  ocean: {
    label: 'Ocean Teal',
    sidebar_color: '#123440',
    primary_color: '#1e6b7b',
    accent_color: '#bce3e6',
  },
  slate: {
    label: 'Slate Navy',
    sidebar_color: '#1b263b',
    primary_color: '#345995',
    accent_color: '#cddcf4',
  },
  plum: {
    label: 'Royal Plum',
    sidebar_color: '#2f1b3c',
    primary_color: '#6b3a80',
    accent_color: '#e5d0f0',
  },
  terracotta: {
    label: 'Warm Terracotta',
    sidebar_color: '#3d211a',
    primary_color: '#9c452d',
    accent_color: '#f2d3c4',
  },
} as const;

export type ThemePresetId = keyof typeof THEME_PRESETS | 'custom';

export const THEME_PRESET_IDS = ['forest', 'ocean', 'slate', 'plum', 'terracotta', 'custom'] as const;

export interface ClinicBranding {
  clinic_name: string;
  location_name: string;
  tagline: string;
  logo_data_url: string | null;
  theme_preset: ThemePresetId;
  primary_color: string;
  sidebar_color: string;
  accent_color: string;
}

export const DEFAULT_BRANDING: Omit<ClinicBranding, 'clinic_name' | 'location_name'> = {
  tagline: 'PRACTICE WORKSPACE',
  logo_data_url: null,
  theme_preset: 'forest',
  primary_color: THEME_PRESETS.forest.primary_color,
  sidebar_color: THEME_PRESETS.forest.sidebar_color,
  accent_color: THEME_PRESETS.forest.accent_color,
};

export const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
export const AA_TEXT_CONTRAST = 4.5;

function luminance(hex: string) {
  const [r, g, b] = [1, 3, 5].map(offset => {
    const channel = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrastRatio(hexA: string, hexB: string) {
  const a = luminance(hexA), b = luminance(hexB);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

export function validateBrandingContrast({ sidebar_color, primary_color, accent_color }:
  Pick<ClinicBranding, 'sidebar_color' | 'primary_color' | 'accent_color'>) {
  return [
    ['White sidebar text on sidebar color', '#ffffff', sidebar_color],
    ['Sidebar accent on sidebar color', accent_color, sidebar_color],
    ['White button text on primary color', '#ffffff', primary_color],
  ].map(([label, foreground, background]) => {
    const ratio = contrastRatio(foreground, background);
    return { label, ratio, passes: ratio >= AA_TEXT_CONTRAST };
  });
}

export const LOGO_DATA_URL_RE = /^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+=*$/;
export const MAX_LOGO_BYTES = 512 * 1024; // 512 KB decoded
export const MAX_LOGO_DATA_URL_LENGTH = Math.ceil((MAX_LOGO_BYTES * 4) / 3) + 64;
