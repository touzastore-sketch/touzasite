import 'dotenv/config';
import express from 'express';
import path from 'path';
import { createServer as createViteServer } from 'vite';
import {
  MAX_PASSWORD_LENGTH,
  MIN_PASSWORD_LENGTH,
  clearFailedLogins,
  createSessionToken,
  extractClientIp,
  isAdminPasswordConfigured,
  isEnvPasswordManaged,
  isRateLimited,
  normalizePasswordInput,
  recordFailedLogin,
  revokeBearerToken,
  setClaimedAdminPassword,
  verifyBearerToken,
  verifyCurrentAdminPassword,
} from './lib/adminAuth';
import { executeAdminDbRequest } from './lib/adminDb';
import ordersHandler from './api/orders';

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

  // Public checkout order submission endpoint (50 KB limit enforced inside handler)
  app.all('/api/orders', (req, res) => {
    void ordersHandler(req, res);
  });

  app.use('/api/admin/db', express.json({ limit: '1mb' }));
  app.use('/api', express.json({ limit: '16kb' }));

  // API Health Endpoint
  app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok', version: 'v2.4.0-touza-20260812', timestamp: Date.now() });
  });

  // Admin Auth Status
  app.get('/api/admin/status', (req, res) => {
    const envManaged = isEnvPasswordManaged();
    const configured = isAdminPasswordConfigured();
    const authenticated = verifyBearerToken(req.headers.authorization) !== null;
    res.json({ configured, envManaged, authenticated });
  });

  // One-time first-run admin password setup/claim route (locked once claimed or when ADMIN_PASSWORD is set)
  app.post('/api/admin/setup', (req, res) => {
    if (isAdminPasswordConfigured()) {
      res.status(409).json({ error: 'Admin password is already configured.' });
      return;
    }

    const rawPassword = req.body?.password;
    const rawConfirmPassword = req.body?.confirmPassword;
    const password = typeof rawPassword === 'string' ? normalizePasswordInput(rawPassword) : '';
    const confirmPassword =
      typeof rawConfirmPassword === 'string' ? normalizePasswordInput(rawConfirmPassword) : undefined;

    if (password.length < MIN_PASSWORD_LENGTH || password.length > MAX_PASSWORD_LENGTH) {
      res.status(400).json({
        error: `Password must be between ${MIN_PASSWORD_LENGTH} and ${MAX_PASSWORD_LENGTH} characters.`,
      });
      return;
    }

    if (confirmPassword !== undefined && confirmPassword !== password) {
      res.status(400).json({ error: 'Passwords do not match.' });
      return;
    }

    setClaimedAdminPassword(password);
    const token = createSessionToken();
    res.status(201).json({ token, envManaged: false });
  });

  // Admin Login
  app.post('/api/admin/login', (req, res) => {
    const clientIp = extractClientIp(req.headers['x-forwarded-for'], req.ip || req.socket.remoteAddress);
    if (isRateLimited(clientIp)) {
      res.status(429).json({ error: 'Too many failed attempts. Please try again later.' });
      return;
    }

    const envManaged = isEnvPasswordManaged();
    if (!isAdminPasswordConfigured()) {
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

    clearFailedLogins(clientIp);
    const token = createSessionToken();
    res.json({ token, envManaged });
  });

  // Admin Change Password (authenticated; only when not overridden by process.env.ADMIN_PASSWORD)
  app.post('/api/admin/change-password', (req, res) => {
    if (!verifyBearerToken(req.headers.authorization)) {
      res.status(401).json({ error: 'Unauthorized.' });
      return;
    }

    if (isEnvPasswordManaged()) {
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

    if (newPassword.length < MIN_PASSWORD_LENGTH || newPassword.length > MAX_PASSWORD_LENGTH) {
      res.status(400).json({
        error: `New password must be between ${MIN_PASSWORD_LENGTH} and ${MAX_PASSWORD_LENGTH} characters.`,
      });
      return;
    }

    setClaimedAdminPassword(newPassword);
    revokeBearerToken(req.headers.authorization);
    const token = createSessionToken();
    res.json({ token });
  });

  // Admin Logout
  app.post('/api/admin/logout', (req, res) => {
    revokeBearerToken(req.headers.authorization);
    res.json({ ok: true });
  });

  // Admin Firestore DB Proxy (Bearer-protected, collection & op allowlisted)
  app.post('/api/admin/db', async (req, res) => {
    if (!verifyBearerToken(req.headers.authorization)) {
      res.status(401).json({ error: 'Unauthorized.' });
      return;
    }
    const result = await executeAdminDbRequest(req.body);
    res.status(result.status).json(result.payload);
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
