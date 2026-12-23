export const dateFormats = ['MDY', 'DMY', 'YMD'] as const;
export const timeFormats = ['12h', '24h'] as const;
export const weightUnits = ['kg', 'lb'] as const;

export type WeightUnit = typeof weightUnits[number];
export type ClinicLocale = {
  locale: string;
  currency: string;
  time_zone: string;
  date_format: typeof dateFormats[number];
  time_format: typeof timeFormats[number];
  weight_unit: WeightUnit;
};

export function supportedLocale(value: string) {
  try { return Intl.DateTimeFormat.supportedLocalesOf(value).length === 1; }
  catch { return false; }
}

export function supportedCurrency(value: string) {
  return Intl.supportedValuesOf('currency').includes(value)
    && new Intl.NumberFormat('en-US', { style: 'currency', currency: value }).resolvedOptions().maximumFractionDigits === 2;
}

export function supportedTimeZone(value: string) {
  try { new Intl.DateTimeFormat('en-US', { timeZone: value }); return !/^[+-]/.test(value); }
  catch { return false; }
}
