// Waitlist signup for the future team tier. Stores ONLY an email address and its
// signup time in the Neon project already used for share links. Off unless
// DATABASE_URL is set; the frontend falls back to mailto on any non-200.
import { neon } from '@neondatabase/serverless';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const MAX_EMAIL_LEN = 254;

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  if (req.method !== 'POST') {
    res.statusCode = 405;
    res.end(JSON.stringify({ error: { code: 'METHOD', message: 'POST only.' } }));
    return;
  }
  const url = process.env.DATABASE_URL;
  if (!url) {
    res.statusCode = 503;
    res.end(JSON.stringify({ error: { code: 'OFF', message: 'Waitlist storage is not configured.' } }));
    return;
  }
  let body = '';
  try {
    body = await new Promise((resolve, reject) => {
      let data = '';
      req.on('data', (c) => {
        data += c;
        if (data.length > 4096) reject(new Error('too large'));
      });
      req.on('end', () => resolve(data));
      req.on('error', reject);
    });
    const email = String(JSON.parse(body).email || '').trim().toLowerCase();
    if (!email || email.length > MAX_EMAIL_LEN || !EMAIL_RE.test(email)) {
      res.statusCode = 400;
      res.end(JSON.stringify({ error: { code: 'EMAIL', message: 'Invalid email address.' } }));
      return;
    }
    const sql = neon(url);
    await sql`
      CREATE TABLE IF NOT EXISTS faultline_waitlist (
        email text PRIMARY KEY,
        created_at timestamptz NOT NULL DEFAULT now()
      )`;
    await sql`INSERT INTO faultline_waitlist (email) VALUES (${email}) ON CONFLICT (email) DO NOTHING`;
    res.statusCode = 200;
    res.end(JSON.stringify({ ok: true }));
  } catch {
    res.statusCode = 500;
    res.end(JSON.stringify({ error: { code: 'INTERNAL', message: 'Could not save the signup.' } }));
  }
}
