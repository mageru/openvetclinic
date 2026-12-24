import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const period = 30;
const encryptedPrefix = 'enc:v1:';

function encryptionKey() {
  const configured = process.env.MFA_ENCRYPTION_KEY || process.env.SESSION_SECRET;
  if (!configured && process.env.NODE_ENV === 'production') throw new Error('Configure MFA_ENCRYPTION_KEY for staff MFA.');
  return createHash('sha256').update('openvetclinic:staff-mfa:').update(configured || 'ovc-dev-mfa-key').digest();
}

export function encryptTotpSecret(secret: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', encryptionKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  return encryptedPrefix + [iv, cipher.getAuthTag(), ciphertext].map(part => part.toString('base64url')).join(':');
}

function decryptTotpSecret(secret: string) {
  const envelope = /^enc:v1:([\w-]{16}):([\w-]{22}):([\w-]{43})$/.exec(secret);
  if (!envelope) return null;
  const [, iv, tag, ciphertext] = envelope.map(part => Buffer.from(part, 'base64url'));
  try {
    const decipher = createDecipheriv('aes-256-gcm', encryptionKey(), iv!, { authTagLength: 16 });
    decipher.setAuthTag(tag!);
    return Buffer.concat([decipher.update(ciphertext!), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

export function encodeBase32(bytes: Uint8Array): string {
  let value = 0, bits = 0, result = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      result += alphabet[(value >>> bits) & 31];
    }
  }
  if (bits) result += alphabet[(value << (5 - bits)) & 31];
  return result;
}

export function decodeBase32(secret: string): Buffer {
  let value = 0, bits = 0;
  const result: number[] = [];
  for (const char of secret.toUpperCase().replace(/=+$/, '')) {
    const index = alphabet.indexOf(char);
    if (index < 0) throw new Error('Invalid Base32 secret');
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      result.push((value >>> bits) & 255);
    }
  }
  if (!result.length || bits >= 5 || (value & ((1 << bits) - 1))) throw new Error('Invalid Base32 secret');
  return Buffer.from(result);
}

export const generateTotpSecret = () => encodeBase32(randomBytes(20));

export function buildOtpAuthUri({ issuer, account, secret }: { issuer: string; account: string; secret: string }) {
  const params = new URLSearchParams({ secret, issuer, algorithm: 'SHA1', digits: '6', period: String(period) });
  return `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(account)}?${params}`;
}

const currentStep = () => Math.floor(Date.now() / (1000 * period));

export function generateTotpCode(secret: string, timeStep = currentStep()): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(timeStep));
  const digest = createHmac('sha1', decodeBase32(secret)).update(counter).digest();
  const offset = digest[digest.length - 1]! & 15;
  return String((digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

export function matchingTotpStep(secret: string, code: string, { window = 1, timeStep = currentStep() } = {}) {
  if (!/^\d{6}$/.test(code)) return null;
  const plain = secret.startsWith('enc:') ? decryptTotpSecret(secret) : secret;
  if (!plain) return null;
  const supplied = Buffer.from(code);
  for (let step = timeStep + window; step >= Math.max(0, timeStep - window); step--) {
    if (timingSafeEqual(supplied, Buffer.from(generateTotpCode(plain, step)))) return step;
  }
  return null;
}

export const verifyTotpCode = (...args: Parameters<typeof matchingTotpStep>) => matchingTotpStep(...args) !== null;

export function generateRecoveryCodes() {
  const codes = new Set<string>();
  while (codes.size < 8) codes.add(encodeBase32(randomBytes(10)).match(/.{4}/g)!.join('-'));
  return [...codes];
}

export function normalizeRecoveryCode(code: string) {
  const normalized = code.toUpperCase().replaceAll('-', '');
  return /^[A-Z2-7]{16}$/.test(normalized) ? normalized : null;
}
