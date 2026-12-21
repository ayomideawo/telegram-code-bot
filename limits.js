import fs from 'node:fs';
import path from 'node:path';

const DATA_DIR = process.env.DATA_DIR || './data';
const LIMITS_PATH = path.join(DATA_DIR, 'limits.json');

const WINDOW_HOURS = Math.max(1, Number(process.env.WEBSITE_LIMIT_HOURS || 24));
const WINDOW_SEC = Math.round(WINDOW_HOURS * 3600);
const WINDOW_MS = WINDOW_SEC * 1000;

const RAW_LIMIT = Number(process.env.WEBSITE_DAILY_LIMIT ?? 1);
const DAILY_LIMIT = Number.isFinite(RAW_LIMIT) ? RAW_LIMIT : 1; // <= 0 means unlimited

const REDIS_URL = (process.env.UPSTASH_REDIS_REST_URL || '').replace(/\/+$/, '');
const REDIS_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || '';
const REDIS_ENABLED = Boolean(REDIS_URL && REDIS_TOKEN);

let localState = { builds: {} };
let saveTimer = null;
let initialized = false;

/* ============================================================
   Helpers
   ============================================================ */

function loadLocal() {
  try {
    if (!fs.existsSync(LIMITS_PATH)) return;
    const parsed = JSON.parse(fs.readFileSync(LIMITS_PATH, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.builds) {
      localState = { builds: parsed.builds };
    }
  } catch {
    // ignore
  }

  const now = Date.now();
  for (const [id, entry] of Object.entries(localState.builds)) {
    if (!entry || now - entry.firstAt >= WINDOW_MS) {
      delete localState.builds[id];
    }
  }
}

function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      fs.mkdirSync(path.dirname(LIMITS_PATH), { recursive: true });
      fs.writeFileSync(LIMITS_PATH, JSON.stringify(localState, null, 2), 'utf8');
    } catch {
      // ignore
    }
  }, 150);
}

function isBypassUser(userId) {
  if (!userId) return false;
  const id = String(userId);
  if (id === 'channel-master') return true;

  const allowed = String(process.env.ALLOWED_USERS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  return allowed.includes(id);
}

export function initLimits() {
  if (initialized) return;
  initialized = true;
  loadLocal();
}

export function getLimitsBackend() {
  return REDIS_ENABLED ? 'upstash' : 'local';
}

export function formatRetryAfter(seconds) {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  if (s <= 60) return `${s}s`;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

/* ============================================================
   Upstash Redis REST
   ============================================================ */

async function redisCall(commandPath, method = 'GET') {
  if (!REDIS_ENABLED) throw new Error('Upstash Redis not configured');

  const res = await fetch(`${REDIS_URL}/${commandPath}`, {
    method,
    headers: { Authorization: `Bearer ${REDIS_TOKEN}` },
    signal: AbortSignal.timeout(8000),
  });

  const data = await res.json().catch(() => ({}));

  if (!res.ok || data?.error) {
    throw new Error(data?.error || `Upstash error ${res.status}`);
  }

  return data?.result;
}

async function reserveRedis(id) {
  const key = `wa_webbuild:${id}`;
  const encoded = encodeURIComponent(key);

  let next = Number(await redisCall(`incr/${encoded}`, 'POST'));
  if (!Number.isFinite(next)) next = 1;

  if (next === 1) {
    await redisCall(`expire/${encoded}/${WINDOW_SEC}`, 'POST').catch(() => {});
  }

  if (next > DAILY_LIMIT) {
    await redisCall(`decr/${encoded}`, 'POST').catch(() => {});

    let ttl = Number(
      await redisCall(`ttl/${encoded}`, 'GET').catch(() => WINDOW_SEC)
    );
    if (!Number.isFinite(ttl) || ttl < 0) ttl = WINDOW_SEC;

    return {
      ok: false,
      retryAfterSeconds: ttl,
      limit: DAILY_LIMIT,
      backend: 'upstash',
    };
  }

  return {
    ok: true,
    remaining: Math.max(0, DAILY_LIMIT - next),
    limit: DAILY_LIMIT,
    backend: 'upstash',
  };
}

async function releaseRedis(id) {
  const key = `wa_webbuild:${id}`;
  const encoded = encodeURIComponent(key);

  const val = Number(await redisCall(`decr/${encoded}`, 'POST').catch(() => 0));

  if (val < 0) {
    await redisCall(`del/${encoded}`, 'POST').catch(() => {});
  }
}

/* ============================================================
   Local file fallback
   ============================================================ */

function reserveLocal(id) {
  const now = Date.now();
  let entry = localState.builds[id];

  if (!entry || now - entry.firstAt >= WINDOW_MS) {
    entry = { count: 0, firstAt: now, lastAt: now };
    localState.builds[id] = entry;
  }

  if (entry.count >= DAILY_LIMIT) {
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((entry.firstAt + WINDOW_MS - now) / 1000)
    );
    return {
      ok: false,
      retryAfterSeconds,
      limit: DAILY_LIMIT,
      backend: 'local',
    };
  }

  entry.count += 1;
  entry.lastAt = now;
  scheduleSave();

  return {
    ok: true,
    remaining: Math.max(0, DAILY_LIMIT - entry.count),
    limit: DAILY_LIMIT,
    backend: 'local',
  };
}

function releaseLocal(id) {
  const entry = localState.builds[id];
  if (!entry) return;

  entry.count = Math.max(0, entry.count - 1);
  if (entry.count === 0) delete localState.builds[id];
  scheduleSave();
}

/* ============================================================
   Public API
   ============================================================ */

export async function reserveWebsiteBuild(userId) {
  const id = String(userId || '').trim();
  if (!id) return { ok: false, retryAfterSeconds: WINDOW_SEC, limit: DAILY_LIMIT };

  if (DAILY_LIMIT <= 0) {
    return { ok: true, unlimited: true, limit: 0, backend: getLimitsBackend() };
  }

  if (isBypassUser(id)) {
    return { ok: true, bypass: true, limit: DAILY_LIMIT, backend: getLimitsBackend() };
  }

  if (REDIS_ENABLED) {
    try {
      return await reserveRedis(id);
    } catch (err) {
      console.warn(
        '⚠️ Upstash reserve failed, falling back to local file:',
        err?.message || err
      );
    }
  }

  return reserveLocal(id);
}

export async function releaseWebsiteBuild(userId) {
  const id = String(userId || '').trim();
  if (!id) return;

  if (DAILY_LIMIT <= 0) return;
  if (isBypassUser(id)) return;

  if (REDIS_ENABLED) {
    try {
      await releaseRedis(id);
      return;
    } catch (err) {
      console.warn(
        '⚠️ Upstash release failed, falling back to local file:',
        err?.message || err
      );
    }
  }

  releaseLocal(id);
}

export async function getWebsiteLimitStatus(userId) {
  const id = String(userId || '').trim();
  const limit = DAILY_LIMIT;

  if (limit <= 0) {
    return { limit: 0, unlimited: true, bypass: false, remaining: Infinity, backend: getLimitsBackend() };
  }

  if (isBypassUser(id)) {
    return { limit, bypass: true, remaining: limit, backend: getLimitsBackend() };
  }

  if (REDIS_ENABLED) {
    try {
      const key = encodeURIComponent(`wa_webbuild:${id}`);
      const used = Number(await redisCall(`get/${key}`, 'GET') || 0);
      let ttl = Number(await redisCall(`ttl/${key}`, 'GET') || 0);
      if (!Number.isFinite(ttl) || ttl < 0) ttl = 0;

      return {
        limit,
        used,
        remaining: Math.max(0, limit - used),
        retryAfterSeconds: used >= limit ? ttl : 0,
        backend: 'upstash',
      };
    } catch {
      // fall through to local
    }
  }

  const now = Date.now();
  const entry = localState.builds[id];

  if (!entry || now - entry.firstAt >= WINDOW_MS) {
    return { limit, used: 0, remaining: limit, retryAfterSeconds: 0, backend: 'local' };
  }

  const used = entry.count;
  const retryAfterSeconds =
    used >= limit
      ? Math.max(1, Math.ceil((entry.firstAt + WINDOW_MS - now) / 1000))
      : 0;

  return {
    limit,
    used,
    remaining: Math.max(0, limit - used),
    retryAfterSeconds,
    backend: 'local',
  };
}
