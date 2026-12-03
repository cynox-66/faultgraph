// Vercel entry for the hosted public GitHub scanner. Same-origin only. See src/server/hosted.ts.
import {
  HOSTED_LIMITS,
  allowedHostsFromEnv,
  createHostedHandler,
} from '../dist/src/server/hosted.js';

const env = process.env;
// Off unless explicitly switched on, and even then only with a durable shared gate.
// There is no non-durable escape hatch in this entry point.
const githubEnabled = env.FAULTLINE_HOSTED_GITHUB === 'on';
// Durable Neon-backed gate. Without both DATABASE_URL and FAULTLINE_IP_SALT there is no gate and
// the scanner stays off. The store is loaded lazily; any failure throws, which the handler maps to 503.
let gate;
if (env.DATABASE_URL && env.FAULTLINE_IP_SALT) {
  let sqlPromise;
  gate = {
    durable: true,
    async check(clientKey) {
      const store = await import('../dist/src/server/store.js');
      sqlPromise ??= import('../dist/src/server/neonClient.js').then((m) => m.createNeonSql(env.DATABASE_URL));
      const sql = await sqlPromise;
      const d = await store.checkScanRate(sql, store.hashClientIp(clientKey, env.FAULTLINE_IP_SALT));
      if (d.allowed) return { ok: true };
      if (d.reason === 'global_total') return { ok: false, budgetExhausted: true };
      return { ok: false, retryAfterSeconds: d.retryAfterSeconds };
    },
  };
}

// Share kill switch. FAULTLINE_SHARE: unset or "on" = save and view; "readonly" = existing links
// still open but no new share is saved; "off" = no share routes at all (capabilities.share false).
const shareMode = (env.FAULTLINE_SHARE ?? 'on').toLowerCase();
let shares;
if (env.DATABASE_URL && env.FAULTLINE_IP_SALT && shareMode !== 'off') {
  let sqlPromise;
  const sqlFn = () => (sqlPromise ??= import('../dist/src/server/neonClient.js').then((m) => m.createNeonSql(env.DATABASE_URL)));
  shares = {
    async create(input) {
      if (shareMode === 'readonly') return null;
      const store = await import('../dist/src/server/store.js');
      const r = await store.createShare(await sqlFn(), {
        repo: input.repo,
        ref: input.ref,
        commitSha: input.commitSha,
        limitsSignature: 'h:' + JSON.stringify(HOSTED_LIMITS),
        graphJson: input.graphJson,
        scannerVersion: '0.1.0',
      });
      if (r.status === 'too_large') return null;
      // Read the saved row back so the response carries its real expiry (a cache hit keeps the original).
      const saved = await store.getShare(await sqlFn(), r.id);
      return { id: r.id, ...(saved ? { expiresAt: saved.expiresAt } : {}) };
    },
    async get(id) {
      const store = await import('../dist/src/server/store.js');
      const row = await store.getShare(await sqlFn(), id);
      return row ? { payloadJson: JSON.stringify(row.payload), repo: row.repo, expiresAt: row.expiresAt } : null;
    },
    async checkRead(clientKey) {
      const store = await import('../dist/src/server/store.js');
      const d = await store.checkReadRate(await sqlFn(), store.hashClientIp(clientKey, env.FAULTLINE_IP_SALT));
      return d.allowed ? { ok: true } : { ok: false, retryAfterSeconds: d.retryAfterSeconds };
    },
  };
}

const handler = createHostedHandler({
  shares,
  githubEnabled,
  allowedHosts: allowedHostsFromEnv(env),
  gate,
  version: '0.1.0',
});

export default function entry(req, res) {
  return handler(req, res).catch(() => {
    if (!res.headersSent) {
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.end(JSON.stringify({ error: { code: 'INTERNAL', message: 'Unexpected server error.' } }));
    } else {
      res.end();
    }
  });
}
