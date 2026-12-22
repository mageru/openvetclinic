export const weightError = 'Enter a weight from 0.001 to 9999 kg with up to 3 decimal places, such as 27.5.';

export const kgToLb = (kg: number) => kg / 0.45359237;

export function weightDeviation(weight: number, previous: number) {
  return Math.abs(weight - previous) / previous * 100;
}

export function isWeightWarning(weight: number, previous: number) {
  return Math.abs(Math.round(weight * 1000) - Math.round(previous * 1000)) * 10 > Math.round(previous * 1000);
}

export function parseWeight(raw: string | number) {
  const value = String(raw).trim();
  if (!/^(?:\d{1,4}(?:[.,]\d{1,3})?|[.,]\d{1,3})$/.test(value)) return null;
  const weight = Number(value.replace(',', '.'));
  return weight >= 0.001 && weight <= 9999 ? weight : null;
}
