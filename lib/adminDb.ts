import { cert, getApp, getApps, initializeApp } from 'firebase-admin/app';
import { Firestore, getFirestore, Query, Timestamp, WhereFilterOp } from 'firebase-admin/firestore';

const FIRESTORE_DATABASE_ID = 'ai-studio-touzashop-b580d05a-fac1-4bc9-bb58-4f3bc5ec6ad6';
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
const ALLOWED_WHERE_OPS = new Set<WhereFilterOp>([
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

let cachedFirestore: Firestore | null = null;

function getAdminFirestore(): Firestore {
  if (cachedFirestore) return cachedFirestore;

  const rawServiceAccount = (process.env.FIREBASE_SERVICE_ACCOUNT || '').trim();
  if (!rawServiceAccount) {
    const err = new Error('Database credentials are not configured.') as Error & { statusCode?: number };
    err.statusCode = 500;
    throw err;
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(rawServiceAccount);
  } catch {
    const err = new Error('Database credentials are invalid.') as Error & { statusCode?: number };
    err.statusCode = 500;
    throw err;
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    const err = new Error('Database credentials are invalid.') as Error & { statusCode?: number };
    err.statusCode = 500;
    throw err;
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

function isValidDocId(id: unknown): id is string {
  return (
    typeof id === 'string' &&
    id.length >= 1 &&
    id.length <= 128 &&
    !id.includes('/') &&
    id !== '.' &&
    id !== '..'
  );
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

export function serializeFirestoreValue(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (value instanceof Timestamp) {
    return value.toDate().toISOString();
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    if (typeof obj.toDate === 'function' && typeof obj.seconds === 'number') {
      return (obj.toDate as () => Date)().toISOString();
    }
    if (
      typeof obj.latitude === 'number' &&
      typeof obj.longitude === 'number' &&
      Object.keys(obj).length <= 3
    ) {
      return { latitude: obj.latitude, longitude: obj.longitude };
    }
    if (
      typeof obj.path === 'string' &&
      typeof obj.id === 'string' &&
      obj.firestore &&
      typeof obj.firestore === 'object'
    ) {
      return obj.path;
    }
    if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
      return Buffer.from(value).toString('base64');
    }
    if (Array.isArray(value)) {
      return value.map((item) => serializeFirestoreValue(item));
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      if (v === undefined) continue;
      out[k] = serializeFirestoreValue(v);
    }
    return out;
  }
  return value;
}

interface ParsedWhere {
  field: string;
  op: WhereFilterOp;
  value: unknown;
}

function parseWhereClauses(rawWhere: unknown): ParsedWhere[] | null {
  if (rawWhere === undefined || rawWhere === null) return [];
  let list: unknown[];
  if (Array.isArray(rawWhere)) {
    if (
      rawWhere.length === 3 &&
      typeof rawWhere[0] === 'string' &&
      typeof rawWhere[1] === 'string' &&
      ALLOWED_WHERE_OPS.has(rawWhere[1] as WhereFilterOp)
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

  const parsed: ParsedWhere[] = [];
  for (const item of list) {
    let field: unknown;
    let op: unknown;
    let value: unknown;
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
      !ALLOWED_WHERE_OPS.has(op as WhereFilterOp) ||
      value === undefined
    ) {
      return null;
    }
    parsed.push({ field, op: op as WhereFilterOp, value });
  }
  return parsed;
}

interface ParsedOrderBy {
  field: string;
  direction: 'asc' | 'desc';
}

function parseOrderByClauses(rawOrderBy: unknown): ParsedOrderBy[] | null {
  if (rawOrderBy === undefined || rawOrderBy === null) return [];
  const items = Array.isArray(rawOrderBy) ? rawOrderBy : [rawOrderBy];
  if (items.length > MAX_ORDER_BY_CLAUSES) return null;

  const parsed: ParsedOrderBy[] = [];
  for (const item of items) {
    let field: unknown;
    let direction: 'asc' | 'desc' = 'asc';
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

export interface AdminDbResult {
  status: number;
  payload: Record<string, unknown>;
}

export async function executeAdminDbRequest(body: unknown): Promise<AdminDbResult> {
  if (!isPlainObject(body)) {
    return { status: 400, payload: { error: 'Request body must be a JSON object.' } };
  }

  const { op, collection, id, data, where, orderBy, limit } = body;

  if (typeof op !== 'string' || !ALLOWED_OPS.has(op)) {
    return { status: 400, payload: { error: 'Invalid or unsupported operation.' } };
  }

  if (typeof collection !== 'string' || !ALLOWED_COLLECTIONS.has(collection)) {
    return { status: 400, payload: { error: 'Invalid or disallowed collection.' } };
  }

  const isSettings = collection === 'settings';
  if (isSettings && id !== undefined && id !== 'store') {
    return { status: 400, payload: { error: 'Settings collection only allows document id "store".' } };
  }

  if (isSettings && op === 'add') {
    return { status: 400, payload: { error: 'Operation "add" is not supported for settings/store.' } };
  }

  const needsId = !isSettings && (op === 'get' || op === 'set' || op === 'update' || op === 'delete');
  if (needsId && !isValidDocId(id)) {
    return { status: 400, payload: { error: 'A valid document id is required.' } };
  }

  if (!isSettings && id !== undefined && !isValidDocId(id)) {
    return { status: 400, payload: { error: 'Invalid document id.' } };
  }

  const needsData = op === 'create' || op === 'add' || op === 'set' || op === 'update';
  if (needsData && !isPlainObject(data)) {
    return { status: 400, payload: { error: 'A valid data object is required.' } };
  }

  const parsedWhere = parseWhereClauses(where);
  if (parsedWhere === null) {
    return { status: 400, payload: { error: 'Invalid "where" query clause.' } };
  }

  const parsedOrderBy = parseOrderByClauses(orderBy);
  if (parsedOrderBy === null) {
    return { status: 400, payload: { error: 'Invalid "orderBy" clause.' } };
  }

  let parsedLimit: number | undefined;
  if (limit !== undefined && limit !== null) {
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit <= 0 || limit > MAX_LIMIT) {
      return { status: 400, payload: { error: `Invalid "limit" (must be integer 1..${MAX_LIMIT}).` } };
    }
    parsedLimit = limit;
  }

  try {
    const db = getAdminFirestore();
    const colRef = db.collection(collection);
    const targetDocId = isSettings ? 'store' : (id as string | undefined);

    if (op === 'list') {
      if (isSettings) {
        const snap = await colRef.doc('store').get();
        const items = snap.exists
          ? [{ ...(serializeFirestoreValue(snap.data()) as Record<string, unknown>), id: snap.id }]
          : [];
        return { status: 200, payload: { ok: true, items } };
      }

      let queryRef: Query = colRef;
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
        ...(serializeFirestoreValue(docSnap.data()) as Record<string, unknown>),
        id: docSnap.id,
      }));
      return { status: 200, payload: { ok: true, items } };
    }

    if (op === 'get') {
      const snap = await colRef.doc(targetDocId!).get();
      const item = snap.exists
        ? { ...(serializeFirestoreValue(snap.data()) as Record<string, unknown>), id: snap.id }
        : null;
      return { status: 200, payload: { ok: true, exists: snap.exists, id: snap.id, item } };
    }

    if (op === 'create') {
      const cleanData = sanitizeInputData(data) as Record<string, unknown>;
      let docRef;
      if (targetDocId) {
        docRef = colRef.doc(targetDocId);
        await docRef.create(cleanData);
      } else {
        docRef = await colRef.add(cleanData);
      }
      const createdSnap = await docRef.get();
      const item = createdSnap.exists
        ? { ...(serializeFirestoreValue(createdSnap.data()) as Record<string, unknown>), id: createdSnap.id }
        : { ...(serializeFirestoreValue(cleanData) as Record<string, unknown>), id: docRef.id };
      return { status: 201, payload: { ok: true, id: docRef.id, item } };
    }

    if (op === 'add') {
      const cleanData = sanitizeInputData(data) as Record<string, unknown>;
      const docRef = await colRef.add(cleanData);
      const createdSnap = await docRef.get();
      const item = createdSnap.exists
        ? { ...(serializeFirestoreValue(createdSnap.data()) as Record<string, unknown>), id: createdSnap.id }
        : { ...(serializeFirestoreValue(cleanData) as Record<string, unknown>), id: docRef.id };
      return { status: 201, payload: { ok: true, id: docRef.id, item } };
    }

    if (op === 'set') {
      const cleanData = sanitizeInputData(data) as Record<string, unknown>;
      const docRef = colRef.doc(targetDocId!);
      const merge = body.merge === true;
      await docRef.set(cleanData, merge ? { merge: true } : {});
      const savedSnap = await docRef.get();
      const item = savedSnap.exists
        ? { ...(serializeFirestoreValue(savedSnap.data()) as Record<string, unknown>), id: savedSnap.id }
        : { ...(serializeFirestoreValue(cleanData) as Record<string, unknown>), id: docRef.id };
      return { status: 200, payload: { ok: true, id: docRef.id, item } };
    }

    if (op === 'update') {
      const cleanData = sanitizeInputData(data) as Record<string, unknown>;
      const docRef = colRef.doc(targetDocId!);
      await docRef.update(cleanData);
      const updatedSnap = await docRef.get();
      const item = updatedSnap.exists
        ? { ...(serializeFirestoreValue(updatedSnap.data()) as Record<string, unknown>), id: updatedSnap.id }
        : null;
      return { status: 200, payload: { ok: true, id: docRef.id, item } };
    }

    if (op === 'delete') {
      const docRef = colRef.doc(targetDocId!);
      await docRef.delete();
      return { status: 200, payload: { ok: true, id: docRef.id, deleted: true } };
    }

    return { status: 400, payload: { error: 'Unsupported operation.' } };
  } catch (err: any) {
    const code = err?.code;
    if (code === 6 || code === 'already-exists') {
      return { status: 409, payload: { error: 'Document already exists.' } };
    }
    if (code === 5 || code === 'not-found') {
      return { status: 404, payload: { error: 'Document not found.' } };
    }
    return { status: 500, payload: { error: 'Database operation failed.' } };
  }
}
