import type { IncomingMessage, ServerResponse } from 'node:http';
import { cert, getApp, getApps, initializeApp } from 'firebase-admin/app';
import { FieldValue, getFirestore, type Firestore } from 'firebase-admin/firestore';

const FIRESTORE_DATABASE_ID = 'ai-studio-touzashop-b580d05a-fac1-4bc9-bb58-4f3bc5ec6ad6';
const MAX_BODY_BYTES = 50 * 1024; // 50 KB
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

let cachedFirestore: Firestore | null = null;

type ApiRequest = IncomingMessage & {
  method?: string;
  body?: unknown;
  headers: Record<string, string | string[] | undefined>;
};

type ApiResponse = ServerResponse & {
  status?: (code: number) => ApiResponse;
  json?: (body: unknown) => void;
};

class HttpError extends Error {
  statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

function getAdminFirestore(): Firestore {
  if (cachedFirestore) return cachedFirestore;

  const rawServiceAccount = (process.env.FIREBASE_SERVICE_ACCOUNT || '').trim();
  if (!rawServiceAccount) {
    throw new HttpError(500, 'Database credentials are not configured.');
  }

  let parsed: Record<string, unknown>;
  try {
    const json = JSON.parse(rawServiceAccount);
    if (!json || typeof json !== 'object' || Array.isArray(json)) {
      throw new Error('Invalid JSON');
    }
    parsed = json as Record<string, unknown>;
  } catch {
    throw new HttpError(500, 'Database credentials are invalid.');
  }

  if (typeof parsed.private_key === 'string') {
    parsed.private_key = parsed.private_key.replace(/\\n/g, '\n');
  }

  const app = getApps().length
    ? getApp()
    : initializeApp({
        credential: cert(parsed as Parameters<typeof cert>[0]),
        ...(typeof parsed.project_id === 'string' && parsed.project_id
          ? { projectId: parsed.project_id }
          : {}),
      });

  cachedFirestore = getFirestore(app, FIRESTORE_DATABASE_ID);
  return cachedFirestore;
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

function sanitizeInputData(value: unknown, depth = 0): unknown {
  if (depth > 20) return null;
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeInputData(item, depth + 1));
  }
  const clean: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_KEYS.has(k) || v === undefined) continue;
    clean[k] = sanitizeInputData(v, depth + 1);
  }
  return clean;
}

function sendJson(res: ApiResponse, statusCode: number, payload: Record<string, unknown>): void {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.statusCode = statusCode;
  res.end(JSON.stringify(payload));
}

async function readJsonBody(req: ApiRequest): Promise<unknown> {
  const contentLengthHeader = req.headers['content-length'];
  const contentLengthStr = Array.isArray(contentLengthHeader)
    ? contentLengthHeader[0]
    : contentLengthHeader;
  if (contentLengthStr) {
    const declaredBytes = Number(contentLengthStr);
    if (Number.isFinite(declaredBytes) && declaredBytes > MAX_BODY_BYTES) {
      throw new HttpError(413, 'Payload too large.');
    }
  }

  if (req.body !== undefined) {
    if (typeof req.body === 'string') {
      if (Buffer.byteLength(req.body, 'utf8') > MAX_BODY_BYTES) {
        throw new HttpError(413, 'Payload too large.');
      }
      try {
        return JSON.parse(req.body);
      } catch {
        return null;
      }
    }
    if (Buffer.isBuffer(req.body)) {
      if (req.body.length > MAX_BODY_BYTES) {
        throw new HttpError(413, 'Payload too large.');
      }
      try {
        return JSON.parse(req.body.toString('utf8'));
      } catch {
        return null;
      }
    }
    if (typeof req.body === 'object' && req.body !== null) {
      const serialized = JSON.stringify(req.body);
      if (Buffer.byteLength(serialized, 'utf8') > MAX_BODY_BYTES) {
        throw new HttpError(413, 'Payload too large.');
      }
      return req.body;
    }
    return null;
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > MAX_BODY_BYTES) {
      throw new HttpError(413, 'Payload too large.');
    }
    chunks.push(buf);
  }

  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export default async function handler(req: ApiRequest, res: ApiResponse): Promise<void> {
  try {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'Method not allowed.' });
      return;
    }

    const body = await readJsonBody(req);
    if (!isPlainObject(body)) {
      sendJson(res, 400, { error: 'Request body must be a JSON object.' });
      return;
    }

    const { items, total, shippingAddress, paymentMethod } = body;

    if (!Array.isArray(items) || items.length === 0) {
      sendJson(res, 400, { error: 'Order must include a non-empty items array.' });
      return;
    }

    if (typeof total !== 'number' || !Number.isFinite(total) || total < 0) {
      sendJson(res, 400, { error: 'Order total must be a valid number.' });
      return;
    }

    if (
      !isPlainObject(shippingAddress) ||
      typeof shippingAddress.phone !== 'string'
    ) {
      sendJson(res, 400, { error: 'اكتب رقم موبايل مصري صحيح من 11 رقم' });
      return;
    }

    const normalizedPhone = shippingAddress.phone
      .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
      .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
      .replace(/[\s-]/g, '')
      .trim();

    if (!/^01[0125]\d{8}$/.test(normalizedPhone)) {
      sendJson(res, 400, { error: 'اكتب رقم موبايل مصري صحيح من 11 رقم' });
      return;
    }

    if (typeof paymentMethod !== 'string' || paymentMethod.trim().length === 0) {
      sendJson(res, 400, { error: 'Order must include paymentMethod.' });
      return;
    }

    const sanitized = sanitizeInputData(body) as Record<string, unknown>;
    delete sanitized.id;
    delete sanitized.createdAt;
    if (isPlainObject(sanitized.shippingAddress)) {
      sanitized.shippingAddress.phone = normalizedPhone;
    }

    const db = getAdminFirestore();
    const docRef = db.collection('orders').doc();

    const orderDoc: Record<string, unknown> = {
      ...sanitized,
      id: docRef.id,
      status:
        typeof sanitized.status === 'string' && sanitized.status.trim().length > 0
          ? sanitized.status
          : 'confirmed',
      createdAt: FieldValue.serverTimestamp(),
    };

    await docRef.set(orderDoc);
    sendJson(res, 201, { ok: true, id: docRef.id });
  } catch (err: unknown) {
    const status = err instanceof HttpError ? err.statusCode : 500;
    if (status === 413) {
      sendJson(res, 413, { error: 'Payload too large.' });
      return;
    }
    if (status >= 400 && status < 500) {
      sendJson(res, status, { error: err instanceof Error ? err.message : 'Bad request.' });
      return;
    }
    sendJson(res, 500, { error: 'Failed to save order.' });
  }
}
