/**
 * Time-based one-time passwords (RFC 6238 over RFC 4226 HOTP) and the
 * encryption of their secrets at rest (p2-auth).
 *
 *   · SHA-1, 6 digits, 30-second steps: what every authenticator app (Google
 *     Authenticator, Microsoft Authenticator, Authy, FreeOTP …) uses by default.
 *   · A code is accepted for the current step and one step either side (clock
 *     drift), compared in constant time, and the matched step is returned so
 *     the caller can refuse the same code twice (replay: user_two_factor.last_used_step).
 *   · Secrets are stored AES-256-GCM encrypted, bound to their account (AAD), under
 *     TWO_FACTOR_ENC_KEY when it is set, else under a key derived by HKDF from
 *     AUTH_REFRESH_SECRET. Rotating whichever of the two is in use makes every
 *     stored secret unreadable: those users must enrol again (an administrator
 *     resets their 2FA). Nothing here logs a secret or a code.
 */
import crypto from 'node:crypto';
import { env } from '../config/env.js';

export const TOTP_DIGITS = 6;
export const TOTP_PERIOD_SECONDS = 30;
/** Steps accepted either side of the current one. */
export const TOTP_WINDOW = 1;
export const TOTP_ISSUER = 'Zolex ERP';

/* ── Base32 (RFC 4648, no padding) ─────────────────────────────────────────── */

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(text: string): Buffer {
  const clean = text.toUpperCase().replace(/[\s=-]/g, '');
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const idx = B32.indexOf(ch);
    if (idx === -1) throw new Error('Invalid base32 character.');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** A new random 160-bit TOTP secret, base32 encoded (RFC 4226 recommends 160 bits). */
export function generateTotpSecret(): string {
  return base32Encode(crypto.randomBytes(20));
}

/* ── HOTP / TOTP ───────────────────────────────────────────────────────────── */

export function hotp(secret: Buffer, counter: number): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const digest = crypto.createHmac('sha1', secret).update(msg).digest();
  const offset = digest[digest.length - 1]! & 0x0f;
  const binary =
    ((digest[offset]! & 0x7f) << 24) |
    ((digest[offset + 1]! & 0xff) << 16) |
    ((digest[offset + 2]! & 0xff) << 8) |
    (digest[offset + 3]! & 0xff);
  return String(binary % 10 ** TOTP_DIGITS).padStart(TOTP_DIGITS, '0');
}

export function currentStep(nowMs = Date.now()): number {
  return Math.floor(nowMs / 1000 / TOTP_PERIOD_SECONDS);
}

/** The code for `step` (tests and the enrolment check use it). */
export function totpAt(secretBase32: string, step: number): string {
  return hotp(base32Decode(secretBase32), step);
}

/**
 * The step `code` matches within the window, or null. Every candidate step is
 * compared (no early exit), each in constant time.
 */
export function matchTotp(secretBase32: string, code: string, nowMs = Date.now()): number | null {
  const normalised = String(code ?? '').replace(/\s+/g, '');
  if (!/^\d{6}$/.test(normalised)) return null;
  const key = base32Decode(secretBase32);
  const now = currentStep(nowMs);
  let matched: number | null = null;
  const given = Buffer.from(normalised);
  for (let delta = -TOTP_WINDOW; delta <= TOTP_WINDOW; delta += 1) {
    const step = now + delta;
    const expected = Buffer.from(hotp(key, step));
    if (crypto.timingSafeEqual(expected, given) && matched === null) matched = step;
  }
  return matched;
}

/** The otpauth:// URI an authenticator app reads from the QR code. */
export function otpauthUri(secretBase32: string, accountName: string): string {
  const label = `${encodeURIComponent(TOTP_ISSUER)}:${encodeURIComponent(accountName)}`;
  const params = new URLSearchParams({
    secret: secretBase32,
    issuer: TOTP_ISSUER,
    algorithm: 'SHA1',
    digits: String(TOTP_DIGITS),
    period: String(TOTP_PERIOD_SECONDS),
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}

/* ── Secret encryption at rest ─────────────────────────────────────────────── */

const ENC_VERSION = 'v1';

function keyMaterial(): string {
  return env.TWO_FACTOR_ENC_KEY && env.TWO_FACTOR_ENC_KEY.length > 0 ? env.TWO_FACTOR_ENC_KEY : env.AUTH_REFRESH_SECRET;
}

function encryptionKey(): Buffer {
  return Buffer.from(crypto.hkdfSync('sha256', Buffer.from(keyMaterial(), 'utf8'), Buffer.from('zolex-erp-2fa'), Buffer.from('totp-secret-v1'), 32));
}

/** HMAC key for recovery codes: long-lived like the TOTP secrets, so it follows the same key material. */
function recoveryHashKey(): Buffer {
  return Buffer.from(crypto.hkdfSync('sha256', Buffer.from(keyMaterial(), 'utf8'), Buffer.from('zolex-erp-2fa'), Buffer.from('recovery-codes-v1'), 32));
}

/** AES-256-GCM with `aad` as authenticated data: the value cannot be moved to another row. */
export function sealString(plain: string, aad: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey(), iv);
  cipher.setAAD(Buffer.from(aad));
  const ciphertext = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${ENC_VERSION}:${Buffer.concat([iv, tag, ciphertext]).toString('base64url')}`;
}

/** Opens what `sealString` produced; null when the key changed or the value was tampered with. */
export function openString(stored: string | null | undefined, aad: string): string | null {
  if (!stored) return null;
  const [version, body] = stored.split(':', 2);
  if (version !== ENC_VERSION || !body) return null;
  try {
    const raw = Buffer.from(body, 'base64url');
    const iv = raw.subarray(0, 12);
    const tag = raw.subarray(12, 28);
    const ciphertext = raw.subarray(28);
    const decipher = crypto.createDecipheriv('aes-256-gcm', encryptionKey(), iv);
    decipher.setAAD(Buffer.from(aad));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

/** Encrypts a base32 secret for `userId` (the user id is authenticated data: a secret cannot be moved to another account). */
export function encryptSecret(secretBase32: string, userId: number | string): string {
  return sealString(secretBase32, `user:${String(userId)}`);
}

/** Decrypts what `encryptSecret` produced; null when the key changed or the value was tampered with. */
export function decryptSecret(stored: string | null | undefined, userId: number | string): string | null {
  return openString(stored, `user:${String(userId)}`);
}

/** The authenticated data binding a session access key to its account. */
export const sessionKeyAad = (userId: number | string) => `session-of:${String(userId)}`;

/* ── Opaque one-time tokens (reset links, sign-in challenges, recovery codes) ─ */

/**
 * HMAC of an opaque token under a purpose label: the database holds only this. Reset links and
 * sign-in challenges live minutes (keyed by AUTH_REFRESH_SECRET); recovery codes live as long as
 * the enrolment, so they use the two-factor key material (TWO_FACTOR_ENC_KEY when set).
 */
export function hashOpaqueToken(token: string, purpose: 'reset' | 'challenge' | 'recovery'): string {
  const key = purpose === 'recovery' ? recoveryHashKey() : Buffer.from(env.AUTH_REFRESH_SECRET, 'utf8');
  return crypto.createHmac('sha256', key).update(`${purpose}:${token}`).digest('hex');
}

export function randomToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('base64url');
}

const RECOVERY_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I/L

/** A recovery code like `K7QM-2XPA-9RTD` (60 bits of entropy). */
export function generateRecoveryCode(): string {
  const chars: string[] = [];
  for (let i = 0; i < 12; i += 1) chars.push(RECOVERY_ALPHABET[crypto.randomInt(RECOVERY_ALPHABET.length)]!);
  return `${chars.slice(0, 4).join('')}-${chars.slice(4, 8).join('')}-${chars.slice(8).join('')}`;
}

/** Recovery codes are compared without case, spaces or dashes. */
export function normaliseRecoveryCode(code: string): string {
  return String(code ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}
