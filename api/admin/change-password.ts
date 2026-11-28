import type { IncomingMessage, ServerResponse } from 'http';
import {
  MAX_PASSWORD_LENGTH,
  MIN_PASSWORD_LENGTH,
  createSessionToken,
  isEnvPasswordManaged,
  normalizePasswordInput,
  revokeBearerToken,
  setClaimedAdminPassword,
  verifyBearerToken,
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

  if (!verifyBearerToken(req.headers.authorization)) {
    sendJson(res, 401, { error: 'Unauthorized.' });
    return;
  }

  if (isEnvPasswordManaged()) {
    sendJson(res, 403, {
      error: 'Admin password is managed by the ADMIN_PASSWORD environment secret.',
    });
    return;
  }

  const body = await readJsonBody(req);
  const currentPassword = body?.currentPassword;
  if (
    typeof currentPassword !== 'string' ||
    currentPassword.length === 0 ||
    currentPassword.length > MAX_PASSWORD_LENGTH ||
    !verifyCurrentAdminPassword(currentPassword)
  ) {
    sendJson(res, 401, { error: 'Current password is incorrect.' });
    return;
  }

  const rawNewPassword = body?.newPassword;
  const newPassword = typeof rawNewPassword === 'string' ? normalizePasswordInput(rawNewPassword) : '';
  if (newPassword.length < MIN_PASSWORD_LENGTH || newPassword.length > MAX_PASSWORD_LENGTH) {
    sendJson(res, 400, {
      error: `New password must be between ${MIN_PASSWORD_LENGTH} and ${MAX_PASSWORD_LENGTH} characters.`,
    });
    return;
  }

  setClaimedAdminPassword(newPassword);
  revokeBearerToken(req.headers.authorization);
  const token = createSessionToken();
  sendJson(res, 200, { token });
}
