import type { IncomingMessage, ServerResponse } from 'http';
import {
  MAX_PASSWORD_LENGTH,
  MIN_PASSWORD_LENGTH,
  createSessionToken,
  isAdminPasswordConfigured,
  normalizePasswordInput,
  setClaimedAdminPassword,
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

  if (isAdminPasswordConfigured()) {
    sendJson(res, 409, { error: 'Admin password is already configured.' });
    return;
  }

  const body = await readJsonBody(req);
  const rawPassword = body?.password;
  const rawConfirmPassword = body?.confirmPassword;
  const password = typeof rawPassword === 'string' ? normalizePasswordInput(rawPassword) : '';
  const confirmPassword =
    typeof rawConfirmPassword === 'string' ? normalizePasswordInput(rawConfirmPassword) : undefined;

  if (password.length < MIN_PASSWORD_LENGTH || password.length > MAX_PASSWORD_LENGTH) {
    sendJson(res, 400, {
      error: `Password must be between ${MIN_PASSWORD_LENGTH} and ${MAX_PASSWORD_LENGTH} characters.`,
    });
    return;
  }

  if (confirmPassword !== undefined && confirmPassword !== password) {
    sendJson(res, 400, { error: 'Passwords do not match.' });
    return;
  }

  setClaimedAdminPassword(password);
  const token = createSessionToken();
  sendJson(res, 201, { token, envManaged: false });
}
