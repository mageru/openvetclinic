import { lbToKg } from './weight.js';

export type ScaleReading = { value: number; unit: 'kg' | 'lb' | 'g' | 'oz'; weightKg: number; stable: boolean };

export function parseScaleReading(raw: string): ScaleReading | null {
  const match = raw.trim().match(/^(?:(?:ST\s*,\s*(?:(?:GS|NT)\s*,\s*)?|S\s+S\s+|S\s+|WT\s*:\s*))?\+?\s*(\d+(?:\.\d+)?|\.\d+)\s*(kg|lbs?|g|oz)(?:\s+(?:G|N))?$/i);
  if (!match) return null;
  const value = Number(match[1]);
  const suffix = match[2].toLowerCase();
  const unit = (suffix === 'lbs' ? 'lb' : suffix) as ScaleReading['unit'];
  if (!Number.isFinite(value) || value <= 0) return null;
  const weightKg = unit === 'kg' ? value : unit === 'g' ? value / 1000 : lbToKg(unit === 'oz' ? value / 16 : value);
  return weightKg > 0 ? { value, unit, weightKg, stable: true } : null;
}

export type ScanResult = {
  code: string;
  patients: { id: string; client_id: string; name: string; species: string; microchip: string; rabies_tag: string; client_name: string;
    check_in_appointment: { id: string; version: number; starts_at: string; status: 'booked' | 'confirmed'; reason: string;
      primary_patient_name: string; is_shared_booking: boolean } | null }[];
  inventory_items: { id: string; code: string; name: string; category: string; track_stock: boolean; on_hand: number;
    lot: { id: string; lot_number: string; expires_on: string | null; on_hand: number } | null }[];
};

type WedgeKey = Pick<KeyboardEvent, 'key' | 'timeStamp' | 'altKey' | 'ctrlKey' | 'metaKey' | 'isComposing' | 'repeat'>;

export function createWedgeScanner(onScan: (code: string) => void) {
  let buffer = '';
  let last = -Infinity;
  return (event: WedgeKey, typing = false) => {
    if (event.key === 'Shift' && !typing) return false;
    const rapid = event.timeStamp - last < 50;
    last = event.timeStamp;
    if (typing || event.altKey || event.ctrlKey || event.metaKey || event.isComposing || event.repeat) {
      buffer = '';
      return false;
    }
    if (event.key === 'Enter' || event.key === 'Tab') {
      const code = rapid ? buffer.trim() : '';
      buffer = '';
      if (code.length < 4 || code.length > 100) return false;
      onScan(code);
      return true;
    }
    if (event.key.length !== 1) buffer = '';
    else if (!rapid) buffer = event.key;
    else if (buffer.length <= 100) buffer += event.key;
    return false;
  };
}
