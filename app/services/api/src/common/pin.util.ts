import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

/** Salted scrypt PIN hashing shared by rider and driver accounts. */
export function hashPin(pin: string): string {
  const salt = randomBytes(16).toString('hex');
  const hash = scryptSync(pin, salt, 32).toString('hex');
  return `${salt}:${hash}`;
}

export function verifyPin(pin: string, stored: string | undefined): boolean {
  if (!stored || !stored.includes(':')) return false;
  const [salt, hash] = stored.split(':');
  try {
    const expected = Buffer.from(hash, 'hex');
    const actual = scryptSync(pin, salt, expected.length);
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

export function assertValidPin(pin: string): void {
  if (!/^\d{4,6}$/.test(pin.trim())) {
    throw new Error('PIN must be 4–6 digits.');
  }
}
