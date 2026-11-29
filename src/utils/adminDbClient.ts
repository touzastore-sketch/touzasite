// In-memory only admin Bearer session token (never persisted to localStorage or sessionStorage)
let inMemoryAdminToken: string | null = null;

export type AdminDbOp = 'list' | 'get' | 'create' | 'add' | 'set' | 'update' | 'delete';

export type AdminDbCollection =
  | 'orders'
  | 'subscribers'
  | 'newsletterCampaigns'
  | 'products'
  | 'categories'
  | 'promoCodes'
  | 'reviews'
  | 'settings';

export type AdminDbWhereClause =
  | { field: string; op: string; value: unknown }
  | [string, string, unknown];

export type AdminDbOrderByClause =
  | string
  | { field: string; direction?: 'asc' | 'desc' };

export interface AdminDbRequestPayload {
  op: AdminDbOp;
  collection: AdminDbCollection;
  id?: string;
  data?: object;
  where?: AdminDbWhereClause | AdminDbWhereClause[];
  orderBy?: AdminDbOrderByClause | AdminDbOrderByClause[];
  limit?: number;
  merge?: boolean;
}

export interface AdminDbListResponse<T = Record<string, unknown>> {
  ok: true;
  items: T[];
}

export interface AdminDbGetResponse<T = Record<string, unknown>> {
  ok: true;
  exists: boolean;
  id: string;
  item: T | null;
}

export interface AdminDbWriteResponse<T = Record<string, unknown>> {
  ok: true;
  id: string;
  item: T | null;
}

export interface AdminDbDeleteResponse {
  ok: true;
  id: string;
  deleted: true;
}

export function getAdminBearerToken(): string | null {
  return inMemoryAdminToken;
}

export function setAdminBearerToken(token: string | null): void {
  inMemoryAdminToken = token;
}

export async function adminDbRequest<T = Record<string, unknown>>(
  payload: AdminDbRequestPayload
): Promise<T> {
  const token = inMemoryAdminToken;
  if (!token) {
    const err = new Error('Admin authentication required.') as Error & { status?: number };
    err.status = 401;
    throw err;
  }

  const res = await fetch('/api/admin/db', {
    method: 'POST',
    cache: 'no-store',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(payload),
  });

  const contentType = res.headers.get('content-type') || '';
  const body = contentType.includes('application/json')
    ? await res.json().catch(() => null)
    : null;

  if (!res.ok) {
    const message =
      (body && typeof body.error === 'string' && body.error) ||
      `Admin database request failed (HTTP ${res.status})`;
    const err = new Error(message) as Error & { status?: number };
    err.status = res.status;
    throw err;
  }

  return body as T;
}
