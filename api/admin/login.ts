import type { IncomingMessage, ServerResponse } from 'http';
import {
  MAX_PASSWORD_LENGTH,
  clearFailedLogins,
  createSessionToken,
  extractClientIp,
  isAdminPasswordConfigured,
  isEnvPasswordManaged,
  isRateLimited,
  recordFailedLogin,
  verifyCurrentAdminPassword,
} from '../../lib/adminAuth';

type ServerlessReq = IncomingMessage & { method?: string; body?: any };
type ServerlessRes = ServerResponse;

function sendJson(res: ServerlessRes, statusCode: number, payload: unknown): void {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.statusCode = statusCode;
  res.end(JSON.stringify(payload));
}

async function readJsonBody(req: ServerlessReq): Promise<Record<string, unknown>> {
  if (req.body && typeof req.body === 'object') return req.body as Record<string, unknown>;
  if (typeof req.body === 'string') {
    try {
      return JSON.parse(req.body);
    } catch {
      return {};
    }
  }
  const chunks: Buffer[] = [];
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

export default async function handler(req: ServerlessReq, res: ServerlessRes): Promise<void> {
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method not allowed.' });
    return;
  }

  const clientIp = extractClientIp(req.headers['x-forwarded-for'], req.socket?.remoteAddress);
  if (isRateLimited(clientIp)) {
    sendJson(res, 429, { error: 'Too many failed attempts. Please try again later.' });
    return;
  }

  const envManaged = isEnvPasswordManaged();
  if (!isAdminPasswordConfigured()) {
    sendJson(res, 409, { error: 'Admin password has not been set yet.', needsSetup: true });
    return;
  }

  const body = await readJsonBody(req);
  const password = body?.password;
  if (typeof password !== 'string' || password.length === 0 || password.length > MAX_PASSWORD_LENGTH) {
    recordFailedLogin(clientIp);
    sendJson(res, 401, { error: 'Invalid password.' });
    return;
  }

  if (!verifyCurrentAdminPassword(password)) {
    recordFailedLogin(clientIp);
    sendJson(res, 401, { error: 'Invalid password.' });
    return;
  }

  clearFailedLogins(clientIp);
  const token = createSessionToken();
  sendJson(res, 200, { token, envManaged });
}
