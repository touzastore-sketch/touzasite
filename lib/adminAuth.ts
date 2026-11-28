import crypto from 'crypto';

export interface PasswordCredential {
  salt: string;
  hash: string;
}

export const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours
export const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
export const MAX_LOGIN_ATTEMPTS = 10;
export const MIN_PASSWORD_LENGTH = 8;
export const MAX_PASSWORD_LENGTH = 128;

// Derive a stable signing key when ADMIN_SESSION_SECRET or ADMIN_PASSWORD is configured (needed for stateless serverless verification),
// falling back to a process-scoped random key in memory.
let ephemeralFallbackKey: string | null = null;
function getSessionSigningKey(): string {
  const explicitSecret = (process.env.ADMIN_SESSION_SECRET || '').trim();
  if (explicitSecret.length > 0) return explicitSecret;
  const envPass = getEnvAdminPassword();
  if (envPass.length > 0) {
    return crypto
      .createHash('sha256')
      .update(`touza-admin-session-v1:${envPass}`)
      .digest('hex');
  }
  if (!ephemeralFallbackKey) {
    ephemeralFallbackKey = crypto.randomBytes(32).toString('hex');
  }
  return ephemeralFallbackKey;
}

let claimedAdminCredential: PasswordCredential | null = null;
const revokedSessionNonces = new Map<string, number>();
const loginAttempts = new Map<string, { count: number; resetAt: number }>();

export function normalizePasswordInput(raw: string): string {
  return raw
    .replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '')
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .trim();
}

export function getEnvAdminPassword(): string {
  return normalizePasswordInput(process.env.ADMIN_PASSWORD || '');
}

export function isEnvPasswordManaged(): boolean {
  return getEnvAdminPassword().length > 0;
}

export function isAdminPasswordConfigured(): boolean {
  return isEnvPasswordManaged() || claimedAdminCredential !== null;
}

export function hashPassword(password: string): PasswordCredential {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return { salt, hash };
}

function verifyScryptPassword(password: string, credential: PasswordCredential): boolean {
  const derived = crypto.scryptSync(password, credential.salt, 64);
  const expected = Buffer.from(credential.hash, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

function verifyEnvPassword(password: string, envPassword: string): boolean {
  const inputDigest = crypto.createHash('sha256').update(password).digest();
  const expectedDigest = crypto.createHash('sha256').update(envPassword).digest();
  return crypto.timingSafeEqual(inputDigest, expectedDigest);
}

export function verifyCurrentAdminPassword(password: string): boolean {
  const normalized = normalizePasswordInput(password);
  const envPassword = getEnvAdminPassword();
  if (envPassword.length > 0) {
    return (
      verifyEnvPassword(password, envPassword) ||
      (normalized.length > 0 && verifyEnvPassword(normalized, envPassword))
    );
  }
  if (!claimedAdminCredential) return false;
  return (
    verifyScryptPassword(password, claimedAdminCredential) ||
    (normalized.length > 0 && verifyScryptPassword(normalized, claimedAdminCredential))
  );
}

export function setClaimedAdminPassword(password: string): void {
  claimedAdminCredential = hashPassword(password);
}

function pruneRevokedNonces(now: number): void {
  for (const [nonce, expiresAt] of revokedSessionNonces.entries()) {
    if (expiresAt <= now) {
      revokedSessionNonces.delete(nonce);
    }
  }
}

export function createSessionToken(): string {
  const now = Date.now();
  pruneRevokedNonces(now);
  const expiresAt = now + SESSION_TTL_MS;
  const nonce = crypto.randomBytes(20).toString('hex');
  const payload = `${expiresAt}.${nonce}`;
  const signature = crypto
    .createHmac('sha256', getSessionSigningKey())
    .update(payload)
    .digest('hex');
  return `${payload}.${signature}`;
}

export function verifyBearerToken(authHeader: string | undefined): { nonce: string; expiresAt: number } | null {
  if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
  const token = authHeader.slice(7).trim();
  const parts = token.split('.');
  if (parts.length !== 3) return null;

  const [expStr, nonce, providedSig] = parts;
  if (!expStr || !nonce || !providedSig) return null;

  const expiresAt = Number(expStr);
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) return null;

  const payload = `${expStr}.${nonce}`;
  const expectedSig = crypto
    .createHmac('sha256', getSessionSigningKey())
    .update(payload)
    .digest('hex');

  const providedBuf = Buffer.from(providedSig, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (providedBuf.length !== expectedBuf.length) return null;
  if (!crypto.timingSafeEqual(providedBuf, expectedBuf)) return null;

  pruneRevokedNonces(Date.now());
  if (revokedSessionNonces.has(nonce)) return null;

  return { nonce, expiresAt };
}

export function revokeBearerToken(authHeader: string | undefined): void {
  const verified = verifyBearerToken(authHeader);
  if (verified) {
    revokedSessionNonces.set(verified.nonce, verified.expiresAt);
  }
}

export function isRateLimited(ip: string): boolean {
  const now = Date.now();
  const entry = loginAttempts.get(ip);
  if (!entry) return false;
  if (now >= entry.resetAt) {
    loginAttempts.delete(ip);
    return false;
  }
  return entry.count >= MAX_LOGIN_ATTEMPTS;
}

export function recordFailedLogin(ip: string): void {
  const now = Date.now();
  const entry = loginAttempts.get(ip);
  if (!entry || now >= entry.resetAt) {
    loginAttempts.set(ip, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
  } else {
    entry.count += 1;
  }
}

export function clearFailedLogins(ip: string): void {
  loginAttempts.delete(ip);
}

export function extractClientIp(
  forwardedFor: string | string[] | undefined,
  fallbackIp?: string
): string {
  if (typeof forwardedFor === 'string' && forwardedFor.trim().length > 0) {
    return forwardedFor.split(',')[0].trim();
  }
  if (Array.isArray(forwardedFor) && forwardedFor.length > 0) {
    return forwardedFor[0].split(',')[0].trim();
  }
  return fallbackIp || 'unknown';
}
