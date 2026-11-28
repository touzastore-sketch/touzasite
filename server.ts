import 'dotenv/config';
import crypto from 'crypto';
import express from 'express';
import path from 'path';
import { createServer as createViteServer } from 'vite';

interface PasswordCredential {
  salt: string;
  hash: string;
}

const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours
const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const MAX_LOGIN_ATTEMPTS = 10;
const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_LENGTH = 128;

const SESSION_SIGNING_KEY =
  (process.env.ADMIN_SESSION_SECRET || '').trim() || crypto.randomBytes(32).toString('hex');

let claimedAdminCredential: PasswordCredential | null = null;
const activeSessions = new Map<string, number>();
const loginAttempts = new Map<string, { count: number; resetAt: number }>();

function normalizePasswordInput(raw: string): string {
  return raw
    .replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '')
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .trim();
}

function getEnvAdminPassword(): string {
  return normalizePasswordInput(process.env.ADMIN_PASSWORD || '');
}

function hashPassword(password: string): PasswordCredential {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return { salt, hash };
}

function verifyScryptPassword(password: string, credential: PasswordCredential): boolean {
  const derived = crypto.scryptSync(password, credential.salt, 64);
  const expected = Buffer.from(credential.hash, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

function verifyEnvPassword(password: string, envPassword: string): boolean {
  const inputDigest = crypto.createHash('sha256').update(password).digest();
  const expectedDigest = crypto.createHash('sha256').update(envPassword).digest();
  return crypto.timingSafeEqual(inputDigest, expectedDigest);
}

function verifyCurrentAdminPassword(password: string): boolean {
  const normalized = normalizePasswordInput(password);
  const envPassword = getEnvAdminPassword();
  if (envPassword.length > 0) {
    return (
      verifyEnvPassword(password, envPassword) ||
      (normalized.length > 0 && verifyEnvPassword(normalized, envPassword))
    );
  }
  if (!claimedAdminCredential) return false;
  return (
    verifyScryptPassword(password, claimedAdminCredential) ||
    (normalized.length > 0 && verifyScryptPassword(normalized, claimedAdminCredential))
  );
}

function pruneExpiredSessions(now: number) {
  for (const [sid, expiresAt] of activeSessions.entries()) {
    if (expiresAt <= now) {
      activeSessions.delete(sid);
    }
  }
}

function createSessionToken(): string {
  const now = Date.now();
  pruneExpiredSessions(now);
  const sessionId = crypto.randomBytes(24).toString('hex');
  const signature = crypto
    .createHmac('sha256', SESSION_SIGNING_KEY)
    .update(sessionId)
    .digest('hex');
  activeSessions.set(sessionId, now + SESSION_TTL_MS);
  return `${sessionId}.${signature}`;
}

function verifyBearerToken(authHeader: string | undefined): string | null {
  if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
  const token = authHeader.slice(7).trim();
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [sessionId, providedSig] = parts;
  if (!sessionId || !providedSig) return null;

  const expectedSig = crypto
    .createHmac('sha256', SESSION_SIGNING_KEY)
    .update(sessionId)
    .digest('hex');

  const providedBuf = Buffer.from(providedSig, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (providedBuf.length !== expectedBuf.length) return null;
  if (!crypto.timingSafeEqual(providedBuf, expectedBuf)) return null;

  const now = Date.now();
  pruneExpiredSessions(now);
  const expiresAt = activeSessions.get(sessionId);
  if (!expiresAt || expiresAt <= now) {
    activeSessions.delete(sessionId);
    return null;
  }
  return sessionId;
}

function getClientIp(req: express.Request): string {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim().length > 0) {
    return forwarded.split(',')[0].trim();
  }
  return req.ip || req.socket.remoteAddress || 'unknown';
}

function isRateLimited(ip: string): boolean {
  const now = Date.now();
  const entry = loginAttempts.get(ip);
  if (!entry) return false;
  if (now >= entry.resetAt) {
    loginAttempts.delete(ip);
    return false;
  }
  return entry.count >= MAX_LOGIN_ATTEMPTS;
}

function recordFailedLogin(ip: string): void {
  const now = Date.now();
  const entry = loginAttempts.get(ip);
  if (!entry || now >= entry.resetAt) {
    loginAttempts.set(ip, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
  } else {
    entry.count += 1;
  }
}

async function startServer() {
  const app = express();
  const PORT = 3000;

  // Custom header middleware to enforce cache control
  app.use((req, res, next) => {
    if (req.path === '/' || req.path.endsWith('.html') || req.path.startsWith('/api/')) {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
    }
    next();
  });

  app.use('/api', express.json({ limit: '16kb' }));

  // API Health Endpoint
  app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok', version: 'v2.4.0-touza-20260812', timestamp: Date.now() });
  });

  // Admin Auth Status
  app.get('/api/admin/status', (req, res) => {
    const envManaged = getEnvAdminPassword().length > 0;
    const configured = envManaged || claimedAdminCredential !== null;
    const authenticated = verifyBearerToken(req.headers.authorization) !== null;
    res.json({ configured, envManaged, authenticated });
  });

  // One-time first-run admin password setup/claim route (locked once claimed or when ADMIN_PASSWORD is set)
  app.post('/api/admin/setup', (req, res) => {
    if (getEnvAdminPassword().length > 0 || claimedAdminCredential !== null) {
      res.status(409).json({ error: 'Admin password is already configured.' });
      return;
    }

    const rawPassword = req.body?.password;
    const rawConfirmPassword = req.body?.confirmPassword;
    const password = typeof rawPassword === 'string' ? normalizePasswordInput(rawPassword) : '';
    const confirmPassword =
      typeof rawConfirmPassword === 'string' ? normalizePasswordInput(rawConfirmPassword) : undefined;

    if (
      password.length < MIN_PASSWORD_LENGTH ||
      password.length > MAX_PASSWORD_LENGTH
    ) {
      res.status(400).json({
        error: `Password must be between ${MIN_PASSWORD_LENGTH} and ${MAX_PASSWORD_LENGTH} characters.`,
      });
      return;
    }

    if (confirmPassword !== undefined && confirmPassword !== password) {
      res.status(400).json({ error: 'Passwords do not match.' });
      return;
    }

    claimedAdminCredential = hashPassword(password);
    const token = createSessionToken();
    res.status(201).json({ token, envManaged: false });
  });

  // Admin Login
  app.post('/api/admin/login', (req, res) => {
    const clientIp = getClientIp(req);
    if (isRateLimited(clientIp)) {
      res.status(429).json({ error: 'Too many failed attempts. Please try again later.' });
      return;
    }

    const envManaged = getEnvAdminPassword().length > 0;
    if (!envManaged && claimedAdminCredential === null) {
      res.status(409).json({ error: 'Admin password has not been set yet.', needsSetup: true });
      return;
    }

    const password = req.body?.password;
    if (typeof password !== 'string' || password.length === 0 || password.length > MAX_PASSWORD_LENGTH) {
      recordFailedLogin(clientIp);
      res.status(401).json({ error: 'Invalid password.' });
      return;
    }

    if (!verifyCurrentAdminPassword(password)) {
      recordFailedLogin(clientIp);
      res.status(401).json({ error: 'Invalid password.' });
      return;
    }

    loginAttempts.delete(clientIp);
    const token = createSessionToken();
    res.json({ token, envManaged });
  });

  // Admin Change Password (authenticated; only when not overridden by process.env.ADMIN_PASSWORD)
  app.post('/api/admin/change-password', (req, res) => {
    const sessionId = verifyBearerToken(req.headers.authorization);
    if (!sessionId) {
      res.status(401).json({ error: 'Unauthorized.' });
      return;
    }

    if (getEnvAdminPassword().length > 0) {
      res.status(403).json({
        error: 'Admin password is managed by the ADMIN_PASSWORD environment secret.',
      });
      return;
    }

    const currentPassword = req.body?.currentPassword;

    if (
      typeof currentPassword !== 'string' ||
      currentPassword.length === 0 ||
      currentPassword.length > MAX_PASSWORD_LENGTH ||
      !verifyCurrentAdminPassword(currentPassword)
    ) {
      res.status(401).json({ error: 'Current password is incorrect.' });
      return;
    }

    const rawNewPassword = req.body?.newPassword;
    const newPassword = typeof rawNewPassword === 'string' ? normalizePasswordInput(rawNewPassword) : '';

    if (
      newPassword.length < MIN_PASSWORD_LENGTH ||
      newPassword.length > MAX_PASSWORD_LENGTH
    ) {
      res.status(400).json({
        error: `New password must be between ${MIN_PASSWORD_LENGTH} and ${MAX_PASSWORD_LENGTH} characters.`,
      });
      return;
    }

    claimedAdminCredential = hashPassword(newPassword);
    activeSessions.clear();
    const token = createSessionToken();
    res.json({ token });
  });

  // Admin Logout
  app.post('/api/admin/logout', (req, res) => {
    const sessionId = verifyBearerToken(req.headers.authorization);
    if (sessionId) {
      activeSessions.delete(sessionId);
    }
    res.json({ ok: true });
  });

  // Vite middleware for development vs static serve for production
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true, allowedHosts: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');

    // Static asset serving with appropriate cache rules
    app.use(
      express.static(distPath, {
        setHeaders: (res, filePath) => {
          if (filePath.endsWith('.html')) {
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0');
            res.setHeader('Pragma', 'no-cache');
            res.setHeader('Expires', '0');
          } else if (filePath.includes('/assets/')) {
            // Immutable hashed assets in Vite
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          } else {
            // General images, videos, posters
            res.setHeader('Cache-Control', 'public, max-age=3600, must-revalidate');
          }
        },
      })
    );

    // SPA fallback route
    app.get('*', (_req, res) => {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`TOUZA Server running on http://0.0.0.0:${PORT}`);
  });
}

startServer();
