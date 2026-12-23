export const massUnits = ['mg', 'micrograms', 'g'] as const;
export const strengthUnits = [...massUnits, 'mg/mL', 'micrograms/mL', 'mg/tablet', 'mg/capsule', 'units/mL', '%'] as const;
export const quantityUnits = ['mL', 'tablets', 'capsules', 'units', 'g', 'patches'] as const;
export const doseUnits = [...massUnits, ...quantityUnits, 'drops'] as const;
export const routes = ['By mouth', 'On the skin', 'Under the skin', 'Into a muscle', 'Into a vein', 'In the eye', 'In the ear', 'Inhaled', 'Rectal'] as const;
export const frequencies = ['Once', 'Every 24 hours', 'Every 12 hours', 'Every 8 hours', 'Every 6 hours', 'Every 48 hours', 'Every 7 days'] as const;

export function decimalText(value: string | number) {
  const decimal = typeof value === 'number'
    ? value.toLocaleString('en-US', { useGrouping: false, maximumFractionDigits: 12 }) : value;
  return decimal.replace(/^0+(?=\d)/, '').replace(/^(?=\.)/, '0').replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
}

export function amountText(value: string | number, unit: string) {
  return decimalText(value) + ' ' + unit;
}

const tallMan: Record<string, string> = {
  dopamine: 'DOPamine', dobutamine: 'DOBUTamine',
  hydroxyzine: 'hydrOXYzine', hydralazine: 'hydrALAZINE',
  prednisone: 'predniSONE', prednisolone: 'prednisoLONE',
  epinephrine: 'EPINEPHrine', ephedrine: 'ePHEDrine',
};

export function drugDisplay(name: string) {
  return name.replace(/[a-z]+/gi, word => Object.hasOwn(tallMan, word.toLowerCase()) ? tallMan[word.toLowerCase()] : word);
}

export function speciesKey(species: string) {
  const value = species.trim().toLowerCase();
  if (['canine', 'dog'].includes(value)) return 'dog';
  if (['feline', 'cat'].includes(value)) return 'cat';
  if (['rabbit', 'lagomorph'].includes(value)) return 'rabbit';
  return value;
}

// Merck Veterinary Manual, Normal Rectal Temperature Ranges.
const rectalTemperatures: Record<string, readonly [number, number]> = {
  dog: [37.5, 39.2], cat: [38.1, 39.2], rabbit: [38.6, 40.1],
};

export function rectalTemperature(species: string) {
  const key = speciesKey(species);
  return Object.hasOwn(rectalTemperatures, key) ? rectalTemperatures[key] : undefined;
}
