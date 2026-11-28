import type { IncomingMessage, ServerResponse } from 'http';
import {
  isAdminPasswordConfigured,
  isEnvPasswordManaged,
  verifyBearerToken,
} from '../../lib/adminAuth';

type ServerlessReq = IncomingMessage & { method?: string; body?: any };
type ServerlessRes = ServerResponse & {
  status?: (code: number) => ServerlessRes;
  json?: (data: unknown) => void;
};

function sendJson(res: ServerlessRes, statusCode: number, payload: unknown): void {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.statusCode = statusCode;
  res.end(JSON.stringify(payload));
}

export default function handler(req: ServerlessReq, res: ServerlessRes): void {
  if (req.method !== 'GET') {
    sendJson(res, 405, { error: 'Method not allowed.' });
    return;
  }

  const envManaged = isEnvPasswordManaged();
  const configured = isAdminPasswordConfigured();
  const authenticated = verifyBearerToken(req.headers.authorization) !== null;
  sendJson(res, 200, { configured, envManaged, authenticated });
}
