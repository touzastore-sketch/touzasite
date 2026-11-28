function sendJson(res, statusCode, payload) {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.statusCode = statusCode;
  res.end(JSON.stringify(payload));
}

export default function handler(req, res) {
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method not allowed.' });
    return;
  }
  const hasEnv = (process.env.ADMIN_PASSWORD || '').trim().length > 0;
  if (hasEnv) {
    sendJson(res, 409, { error: 'Admin password is already configured.' });
    return;
  }
  sendJson(res, 503, {
    error: 'Please set ADMIN_PASSWORD in your hosting Environment Variables and redeploy.',
    envMissing: true,
  });
}
