import type { IncomingMessage, ServerResponse } from 'http';
import { revokeBearerToken } from '../../lib/adminAuth';

type ServerlessReq = IncomingMessage & { method?: string };
type ServerlessRes = ServerResponse;

function sendJson(res: ServerlessRes, statusCode: number, payload: unknown): void {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.statusCode = statusCode;
  res.end(JSON.stringify(payload));
}

export default function handler(req: ServerlessReq, res: ServerlessRes): void {
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method not allowed.' });
    return;
  }

  revokeBearerToken(req.headers.authorization);
  sendJson(res, 200, { ok: true });
}
