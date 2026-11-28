import crypto from 'node:crypto';

const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
const MAX_LOGIN_ATTEMPTS = 10;
const MAX_PASSWORD_LENGTH = 128;

const loginAttempts = new Map();

function normalizePasswordInput(raw) {
  return String(raw || '')
    .replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '')
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .trim();
}

function getEnvAdminPassword() {
  return normalizePasswordInput(process.env.ADMIN_PASSWORD || '');
}

function getSessionSigningKey(envPass) {
  const explicitSecret = (process.env.ADMIN_SESSION_SECRET || '').trim();
  if (explicitSecret.length > 0) return explicitSecret;
  return crypto.createHash('sha256').update(`touza-admin-session-v1:${envPass}`).digest('hex');
}

function verifyEnvPassword(input, envPassword) {
  const inputDigest = crypto.createHash('sha256').update(input).digest();
  const expectedDigest = crypto.createHash('sha256').update(envPassword).digest();
  return crypto.timingSafeEqual(inputDigest, expectedDigest);
}

function createSessionToken(envPass) {
  const expiresAt = Date.now() + SESSION_TTL_MS;
  const nonce = crypto.randomBytes(20).toString('hex');
  const payload = `${expiresAt}.${nonce}`;
  const signature = crypto
    .createHmac('sha256', getSessionSigningKey(envPass))
    .update(payload)
    .digest('hex');
  return `${payload}.${signature}`;
}

function extractClientIp(forwardedFor, fallbackIp) {
  if (typeof forwardedFor === 'string' && forwardedFor.trim().length > 0) {
    return forwardedFor.split(',')[0].trim();
  }
  if (Array.isArray(forwardedFor) && forwardedFor.length > 0) {
    return String(forwardedFor[0]).split(',')[0].trim();
  }
  return fallbackIp || 'unknown';
}

function isRateLimited(ip) {
  const now = Date.now();
  const entry = loginAttempts.get(ip);
  if (!entry) return false;
  if (now >= entry.resetAt) {
    loginAttempts.delete(ip);
    return false;
  }
  return entry.count >= MAX_LOGIN_ATTEMPTS;
}

function recordFailedLogin(ip) {
  const now = Date.now();
  const entry = loginAttempts.get(ip);
  if (!entry || now >= entry.resetAt) {
    loginAttempts.set(ip, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
  } else {
    entry.count += 1;
  }
}

function sendJson(res, statusCode, payload) {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.statusCode = statusCode;
  res.end(JSON.stringify(payload));
}

async function readJsonBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string') {
    try {
      return JSON.parse(req.body);
    } catch {
      return {};
    }
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > 16 * 1024) break;
    chunks.push(buf);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    return {};
  }
}

export default async function handler(req, res) {
  try {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'Method not allowed.' });
      return;
    }

    const clientIp = extractClientIp(req.headers?.['x-forwarded-for'], req.socket?.remoteAddress);
    if (isRateLimited(clientIp)) {
      sendJson(res, 429, { error: 'Too many failed attempts. Please try again later.' });
      return;
    }

    const envPassword = getEnvAdminPassword();
    if (envPassword.length === 0) {
      sendJson(res, 503, {
        error: 'ADMIN_PASSWORD environment variable is not configured on this host.',
        envMissing: true,
      });
      return;
    }

    const body = await readJsonBody(req);
    const password = body?.password;
    if (typeof password !== 'string' || password.length === 0 || password.length > MAX_PASSWORD_LENGTH) {
      recordFailedLogin(clientIp);
      sendJson(res, 401, { error: 'Invalid password.' });
      return;
    }

    const normalized = normalizePasswordInput(password);
    const matched =
      verifyEnvPassword(password, envPassword) ||
      (normalized.length > 0 && verifyEnvPassword(normalized, envPassword));

    if (!matched) {
      recordFailedLogin(clientIp);
      sendJson(res, 401, { error: 'Invalid password.' });
      return;
    }

    loginAttempts.delete(clientIp);
    const token = createSessionToken(envPassword);
    sendJson(res, 200, { token, envManaged: true });
  } catch {
    sendJson(res, 500, { error: 'Login verification error.' });
  }
}
