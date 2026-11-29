import crypto from 'node:crypto';
import { cert, getApp, getApps, initializeApp } from 'firebase-admin/app';
import { getFirestore, Timestamp } from 'firebase-admin/firestore';

const FIRESTORE_DATABASE_ID = 'ai-studio-touzashop-b580d05a-fac1-4bc9-bb58-4f3bc5ec6ad6';
const MAX_BODY_BYTES = 1024 * 1024; // 1MB
const MAX_LIMIT = 1000;
const MAX_WHERE_CLAUSES = 10;
const MAX_ORDER_BY_CLAUSES = 4;

const ALLOWED_OPS = new Set(['list', 'get', 'create', 'add', 'set', 'update', 'delete']);
const ALLOWED_COLLECTIONS = new Set([
  'orders',
  'subscribers',
  'newsletterCampaigns',
  'products',
  'categories',
  'promoCodes',
  'reviews',
  'settings',
]);
const ALLOWED_WHERE_OPS = new Set([
  '==',
  '!=',
  '<',
  '<=',
  '>',
  '>=',
  'in',
  'not-in',
  'array-contains',
  'array-contains-any',
]);
const SAFE_FIELD_RE = /^[a-zA-Z0-9_.-]{1,100}$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

let cachedFirestore = null;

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

function getAdminFirestore() {
  if (cachedFirestore) return cachedFirestore;

  const rawServiceAccount = (process.env.FIREBASE_SERVICE_ACCOUNT || '').trim();
  if (!rawServiceAccount) {
    const err = new Error('Database credentials are not configured.');
    err.statusCode = 500;
    throw err;
  }

  let parsed;
  try {
    parsed = JSON.parse(rawServiceAccount);
  } catch {
    const err = new Error('Database credentials are invalid.');
    err.statusCode = 500;
    throw err;
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    const err = new Error('Database credentials are invalid.');
    err.statusCode = 500;
    throw err;
  }

  if (typeof parsed.private_key === 'string') {
    parsed.private_key = parsed.private_key.replace(/\\n/g, '\n');
  }

  const app = getApps().length
    ? getApp()
    : initializeApp({
        credential: cert(parsed),
        ...(typeof parsed.project_id === 'string' && parsed.project_id
          ? { projectId: parsed.project_id }
          : {}),
      });

  cachedFirestore = getFirestore(app, FIRESTORE_DATABASE_ID);
  return cachedFirestore;
}

function isPlainObject(val) {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

function isValidDocId(id) {
  return (
    typeof id === 'string' &&
    id.length >= 1 &&
    id.length <= 128 &&
    !id.includes('/') &&
    id !== '.' &&
    id !== '..'
  );
}

function sanitizeInputData(value, depth = 0) {
  if (depth > 20) return null;
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeInputData(item, depth + 1));
  }
  const clean = {};
  for (const [k, v] of Object.entries(value)) {
    if (FORBIDDEN_KEYS.has(k) || v === undefined) continue;
    clean[k] = sanitizeInputData(v, depth + 1);
  }
  return clean;
}

function serializeFirestoreValue(value) {
  if (value === null || value === undefined) return value;
  if (value instanceof Timestamp) {
    return value.toDate().toISOString();
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === 'object') {
    if (typeof value.toDate === 'function' && typeof value.seconds === 'number') {
      return value.toDate().toISOString();
    }
    if (
      typeof value.latitude === 'number' &&
      typeof value.longitude === 'number' &&
      Object.keys(value).length <= 3
    ) {
      return { latitude: value.latitude, longitude: value.longitude };
    }
    if (
      typeof value.path === 'string' &&
      typeof value.id === 'string' &&
      value.firestore &&
      typeof value.firestore === 'object'
    ) {
      return value.path;
    }
    if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
      return Buffer.from(value).toString('base64');
    }
    if (Array.isArray(value)) {
      return value.map((item) => serializeFirestoreValue(item));
    }
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue;
      out[k] = serializeFirestoreValue(v);
    }
    return out;
  }
  return value;
}

function parseWhereClauses(rawWhere) {
  if (rawWhere === undefined || rawWhere === null) return [];
  let list;
  if (Array.isArray(rawWhere)) {
    // Support single tuple [field, op, value] or array of clauses
    if (
      rawWhere.length === 3 &&
      typeof rawWhere[0] === 'string' &&
      typeof rawWhere[1] === 'string' &&
      ALLOWED_WHERE_OPS.has(rawWhere[1])
    ) {
      list = [{ field: rawWhere[0], op: rawWhere[1], value: rawWhere[2] }];
    } else {
      list = rawWhere;
    }
  } else if (isPlainObject(rawWhere)) {
    list = [rawWhere];
  } else {
    return null;
  }

  if (list.length > MAX_WHERE_CLAUSES) return null;

  const parsed = [];
  for (const item of list) {
    let field;
    let op;
    let value;
    if (Array.isArray(item) && item.length === 3) {
      [field, op, value] = item;
    } else if (isPlainObject(item)) {
      field = item.field;
      op = item.op;
      value = item.value;
    } else {
      return null;
    }
    if (
      typeof field !== 'string' ||
      !SAFE_FIELD_RE.test(field) ||
      FORBIDDEN_KEYS.has(field) ||
      typeof op !== 'string' ||
      !ALLOWED_WHERE_OPS.has(op) ||
      value === undefined
    ) {
      return null;
    }
    parsed.push({ field, op, value });
  }
  return parsed;
}

function parseOrderByClauses(rawOrderBy) {
  if (rawOrderBy === undefined || rawOrderBy === null) return [];
  const items = Array.isArray(rawOrderBy) ? rawOrderBy : [rawOrderBy];
  if (items.length > MAX_ORDER_BY_CLAUSES) return null;

  const parsed = [];
  for (const item of items) {
    let field;
    let direction = 'asc';
    if (typeof item === 'string') {
      field = item;
    } else if (isPlainObject(item)) {
      field = item.field;
      if (item.direction !== undefined) {
        if (item.direction !== 'asc' && item.direction !== 'desc') return null;
        direction = item.direction;
      }
    } else {
      return null;
    }
    if (typeof field !== 'string' || !SAFE_FIELD_RE.test(field) || FORBIDDEN_KEYS.has(field)) {
      return null;
    }
    parsed.push({ field, direction });
  }
  return parsed;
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
      return null;
    }
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      const err = new Error('Payload too large.');
      err.statusCode = 413;
      throw err;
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

export default async function handler(req, res) {
  try {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'Method not allowed.' });
      return;
    }

    if (!verifyBearerToken(req.headers?.authorization)) {
      sendJson(res, 401, { error: 'Unauthorized.' });
      return;
    }

    const body = await readJsonBody(req);
    if (!isPlainObject(body)) {
      sendJson(res, 400, { error: 'Request body must be a JSON object.' });
      return;
    }

    const { op, collection, id, data, where, orderBy, limit } = body;

    if (typeof op !== 'string' || !ALLOWED_OPS.has(op)) {
      sendJson(res, 400, { error: 'Invalid or unsupported operation.' });
      return;
    }

    if (typeof collection !== 'string' || !ALLOWED_COLLECTIONS.has(collection)) {
      sendJson(res, 400, { error: 'Invalid or disallowed collection.' });
      return;
    }

    const isSettings = collection === 'settings';
    if (isSettings && id !== undefined && id !== 'store') {
      sendJson(res, 400, { error: 'Settings collection only allows document id "store".' });
      return;
    }

    if (isSettings && op === 'add') {
      sendJson(res, 400, { error: 'Operation "add" is not supported for settings/store.' });
      return;
    }

    const needsId = !isSettings && (op === 'get' || op === 'set' || op === 'update' || op === 'delete');
    if (needsId && !isValidDocId(id)) {
      sendJson(res, 400, { error: 'A valid document id is required.' });
      return;
    }

    if (!isSettings && id !== undefined && !isValidDocId(id)) {
      sendJson(res, 400, { error: 'Invalid document id.' });
      return;
    }

    const needsData = op === 'create' || op === 'add' || op === 'set' || op === 'update';
    if (needsData && !isPlainObject(data)) {
      sendJson(res, 400, { error: 'A valid data object is required.' });
      return;
    }

    const parsedWhere = parseWhereClauses(where);
    if (parsedWhere === null) {
      sendJson(res, 400, { error: 'Invalid "where" query clause.' });
      return;
    }

    const parsedOrderBy = parseOrderByClauses(orderBy);
    if (parsedOrderBy === null) {
      sendJson(res, 400, { error: 'Invalid "orderBy" clause.' });
      return;
    }

    let parsedLimit;
    if (limit !== undefined && limit !== null) {
      if (typeof limit !== 'number' || !Number.isInteger(limit) || limit <= 0 || limit > MAX_LIMIT) {
        sendJson(res, 400, { error: `Invalid "limit" (must be integer 1..${MAX_LIMIT}).` });
        return;
      }
      parsedLimit = limit;
    }

    const db = getAdminFirestore();
    const colRef = db.collection(collection);
    const targetDocId = isSettings ? 'store' : id;

    if (op === 'list') {
      if (isSettings) {
        const snap = await colRef.doc('store').get();
        const items = snap.exists ? [{ ...serializeFirestoreValue(snap.data()), id: snap.id }] : [];
        sendJson(res, 200, { ok: true, items });
        return;
      }

      let queryRef = colRef;
      for (const clause of parsedWhere) {
        queryRef = queryRef.where(clause.field, clause.op, clause.value);
      }
      for (const order of parsedOrderBy) {
        queryRef = queryRef.orderBy(order.field, order.direction);
      }
      if (parsedLimit !== undefined) {
        queryRef = queryRef.limit(parsedLimit);
      }

      const snap = await queryRef.get();
      const items = snap.docs.map((docSnap) => ({
        ...serializeFirestoreValue(docSnap.data()),
        id: docSnap.id,
      }));
      sendJson(res, 200, { ok: true, items });
      return;
    }

    if (op === 'get') {
      const snap = await colRef.doc(targetDocId).get();
      const item = snap.exists ? { ...serializeFirestoreValue(snap.data()), id: snap.id } : null;
      sendJson(res, 200, { ok: true, exists: snap.exists, id: snap.id, item });
      return;
    }

    if (op === 'create') {
      const cleanData = sanitizeInputData(data);
      let docRef;
      if (targetDocId) {
        docRef = colRef.doc(targetDocId);
        await docRef.create(cleanData);
      } else {
        docRef = await colRef.add(cleanData);
      }
      const createdSnap = await docRef.get();
      const item = createdSnap.exists
        ? { ...serializeFirestoreValue(createdSnap.data()), id: createdSnap.id }
        : { ...serializeFirestoreValue(cleanData), id: docRef.id };
      sendJson(res, 201, { ok: true, id: docRef.id, item });
      return;
    }

    if (op === 'add') {
      const cleanData = sanitizeInputData(data);
      const docRef = await colRef.add(cleanData);
      const createdSnap = await docRef.get();
      const item = createdSnap.exists
        ? { ...serializeFirestoreValue(createdSnap.data()), id: createdSnap.id }
        : { ...serializeFirestoreValue(cleanData), id: docRef.id };
      sendJson(res, 201, { ok: true, id: docRef.id, item });
      return;
    }

    if (op === 'set') {
      const cleanData = sanitizeInputData(data);
      const docRef = colRef.doc(targetDocId);
      const merge = body.merge === true;
      await docRef.set(cleanData, merge ? { merge: true } : {});
      const savedSnap = await docRef.get();
      const item = savedSnap.exists
        ? { ...serializeFirestoreValue(savedSnap.data()), id: savedSnap.id }
        : { ...serializeFirestoreValue(cleanData), id: docRef.id };
      sendJson(res, 200, { ok: true, id: docRef.id, item });
      return;
    }

    if (op === 'update') {
      const cleanData = sanitizeInputData(data);
      const docRef = colRef.doc(targetDocId);
      await docRef.update(cleanData);
      const updatedSnap = await docRef.get();
      const item = updatedSnap.exists
        ? { ...serializeFirestoreValue(updatedSnap.data()), id: updatedSnap.id }
        : null;
      sendJson(res, 200, { ok: true, id: docRef.id, item });
      return;
    }

    if (op === 'delete') {
      const docRef = colRef.doc(targetDocId);
      await docRef.delete();
      sendJson(res, 200, { ok: true, id: docRef.id, deleted: true });
      return;
    }

    sendJson(res, 400, { error: 'Unsupported operation.' });
  } catch (err) {
    const status = typeof err?.statusCode === 'number' ? err.statusCode : 500;
    if (status === 413) {
      sendJson(res, 413, { error: 'Payload too large.' });
      return;
    }
    const code = err?.code;
    if (code === 6 || code === 'already-exists') {
      sendJson(res, 409, { error: 'Document already exists.' });
      return;
    }
    if (code === 5 || code === 'not-found') {
      sendJson(res, 404, { error: 'Document not found.' });
      return;
    }
    if (status >= 400 && status < 500) {
      sendJson(res, status, { error: err?.message || 'Bad request.' });
      return;
    }
    sendJson(res, 500, { error: 'Database operation failed.' });
  }
}
