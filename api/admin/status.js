import crypto from 'node:crypto';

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

function getSessionSigningKey() {
  const explicitSecret = (process.env.ADMIN_SESSION_SECRET || '').trim();
  if (explicitSecret.length > 0) return explicitSecret;
  const envPass = getEnvAdminPassword();
  if (envPass.length > 0) {
    return crypto.createHash('sha256').update(`touza-admin-session-v1:${envPass}`).digest('hex');
  }
  return null;
}

function verifyBearerToken(authHeader) {
  const signingKey = getSessionSigningKey();
  if (!signingKey || typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) {
    return false;
  }
  const token = authHeader.slice(7).trim();
  const parts = token.split('.');
  if (parts.length !== 3) return false;
  const [expStr, nonce, providedSig] = parts;
  if (!expStr || !nonce || !providedSig) return false;
  const expiresAt = Number(expStr);
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) return false;

  const expectedSig = crypto
    .createHmac('sha256', signingKey)
    .update(`${expStr}.${nonce}`)
    .digest('hex');

  const providedBuf = Buffer.from(providedSig, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (providedBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(providedBuf, expectedBuf);
}

function sendJson(res, statusCode, payload) {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.statusCode = statusCode;
  res.end(JSON.stringify(payload));
}

export default function handler(req, res) {
  try {
    if (req.method !== 'GET') {
      sendJson(res, 405, { error: 'Method not allowed.' });
      return;
    }
    const envManaged = getEnvAdminPassword().length > 0;
    const authenticated = verifyBearerToken(req.headers?.authorization);
    sendJson(res, 200, { configured: envManaged, envManaged, authenticated });
  } catch {
    sendJson(res, 500, { error: 'Status check error.' });
  }
}
