import zlib from 'node:zlib';

const NETLIFY_API = 'https://api.netlify.com/api/v1';

export function isNetlifyEnabled() {
  return Boolean(process.env.NETLIFY_AUTH_TOKEN);
}

/* ============================================================
   Tiny pure-Node ZIP builder (no external dependencies)
   ============================================================ */

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function dosDateTime(date = new Date()) {
  const year = Math.max(1980, date.getFullYear());
  const dosTime =
    ((date.getHours() & 0x1f) << 11) |
    ((date.getMinutes() & 0x3f) << 5) |
    ((date.getSeconds() >> 1) & 0x1f);
  const dosDate =
    (((year - 1980) & 0x7f) << 9) |
    (((date.getMonth() + 1) & 0x0f) << 5) |
    (date.getDate() & 0x1f);
  return { dosTime, dosDate };
}

export function createZip(files) {
  const entries = [];
  const centralParts = [];
  let offset = 0;
  const { dosTime, dosDate } = dosDateTime();

  for (const file of files) {
    const nameBuf = Buffer.from(String(file.name).replace(/^\/+/, ''), 'utf8');
    const raw = Buffer.isBuffer(file.data)
      ? file.data
      : Buffer.from(String(file.data || ''), 'utf8');

    const crc = crc32(raw);
    const compressed = zlib.deflateRawSync(raw, { level: 9 });
    const useDeflate = compressed.length < raw.length;
    const method = useDeflate ? 8 : 0;
    const data = useDeflate ? compressed : raw;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(data.length, 18);
    localHeader.writeUInt32LE(raw.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    entries.push(localHeader, nameBuf, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);

    centralParts.push(central, nameBuf);

    offset += localHeader.length + nameBuf.length + data.length;
  }

  const centralSize = centralParts.reduce((sum, b) => sum + b.length, 0);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...entries, ...centralParts, eocd]);
}

/* ============================================================
   Site name helper
   ============================================================ */

export function makeNetlifySubdomain(finalUrl, brandPrefix = '') {
  let host = 'site';
  try {
    host = new URL(finalUrl).hostname.replace(/^www\./, '');
  } catch {
    // ignore
  }

  const prefix = String(brandPrefix || process.env.NETLIFY_SITE_PREFIX || 'fetch')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .slice(0, 14);

  const base = host
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 26);

  const rand = Math.random().toString(36).slice(2, 7);
  return `${prefix ? prefix + '-' : ''}${base || 'site'}-${rand}`.slice(0, 63);
}

/* ============================================================
   Netlify API helper
   ============================================================ */

async function netlifyFetch(path, options = {}) {
  const token = process.env.NETLIFY_AUTH_TOKEN;
  if (!token) throw new Error('NETLIFY_AUTH_TOKEN is not configured');

  const response = await fetch(`${NETLIFY_API}${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(options.headers || {}),
    },
    signal: AbortSignal.timeout(Number(process.env.NETLIFY_TIMEOUT_MS || 60000)),
  });

  const text = await response.text();
  let payload = null;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    payload = null;
  }

  if (!response.ok) {
    const message =
      payload?.message ||
      payload?.error ||
      text.slice(0, 200) ||
      `Netlify API error ${response.status}`;
    throw new Error(message);
  }

  return payload;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ============================================================
   Make site public (remove password / SSO / lock)
   ============================================================ */

async function forcePublicSite(siteId) {
  // Try clearing password protection and SSO
  try {
    await netlifyFetch(`/sites/${siteId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        password: null,
        sso_login: false,
      }),
    });
    return;
  } catch {
    // Some tokens/plans reject sso_login or password — try password only
  }

  try {
    await netlifyFetch(`/sites/${siteId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: null }),
    });
  } catch {
    // ignore — if team has enforced SSO we can't override via API
  }
}

/* ============================================================
   Wait for deploy to become ready and published
   ============================================================ */

async function waitForLiveDeploy(siteId, deployId, timeoutMs = 25000) {
  const start = Date.now();
  let last = null;

  while (Date.now() - start < timeoutMs) {
    try {
      const site = await netlifyFetch(`/sites/${siteId}`);
      last = site;

      const pub = site?.published_deploy;
      if (
        pub &&
        (!deployId || pub.id === deployId || pub.state === 'ready') &&
        pub.state === 'ready'
      ) {
        return site;
      }
    } catch {
      // keep polling
    }

    try {
      if (deployId) {
        const deploy = await netlifyFetch(`/deploys/${deployId}`);
        if (deploy?.state === 'ready') {
          // Ensure it is the published deploy
          const site = await netlifyFetch(`/sites/${siteId}`);
          if (!site?.published_deploy || site.published_deploy.id !== deployId) {
            try {
              await netlifyFetch(`/deploys/${deployId}/restore`, {
                method: 'POST',
              });
            } catch {
              // ignore
            }
          }
          return await netlifyFetch(`/sites/${siteId}`);
        }
      }
    } catch {
      // keep polling
    }

    await sleep(1200);
  }

  // Timeout — return whatever we have last
  return last || (await netlifyFetch(`/sites/${siteId}`).catch(() => null));
}

/* ============================================================
   Netlify Deploy (auto-public)
   ============================================================ */

export async function deployToNetlify({ files, siteName, finalUrl }) {
  if (!isNetlifyEnabled()) {
    throw new Error('NETLIFY_AUTH_TOKEN is not configured');
  }

  const desiredName = siteName || makeNetlifySubdomain(finalUrl || 'site');

  /* 1. Create site (fallback to random name if subdomain is taken) */
  let site = null;
  try {
    site = await netlifyFetch('/sites', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: desiredName }),
    });
  } catch {
    site = await netlifyFetch('/sites', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
  }

  if (!site?.id) throw new Error('Netlify did not return a site id');

  /* 2. Force public (clear password / SSO) BEFORE uploading */
  await forcePublicSite(site.id);

  /* 3. Build ZIP */
  const zipFiles = files.map((f) => ({
    name: f.name,
    data: Buffer.from(String(f.data || ''), 'utf8'),
  }));

  // SPA fallback redirect so any route resolves to index.html
  zipFiles.push({
    name: '_redirects',
    data: Buffer.from('/*    /index.html   200\n', 'utf8'),
  });

  const zipBuffer = createZip(zipFiles);

  /* 4. Upload ZIP deploy (production deploy) */
  const deploy = await netlifyFetch(`/sites/${site.id}/deploys`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/zip' },
    body: zipBuffer,
  });

  /* 5. Wait until deploy is live + published */
  const liveSite = await waitForLiveDeploy(site.id, deploy?.id);

  /* 6. Force public again after deploy (some accounts apply protection on publish) */
  await forcePublicSite(site.id);

  const pub = liveSite?.published_deploy || deploy || {};
  const liveUrl =
    liveSite?.ssl_url ||
    liveSite?.url ||
    (liveSite?.name ? `https://${liveSite.name}.netlify.app` : null) ||
    site.ssl_url ||
    site.url ||
    `https://${site.name}.netlify.app`;

  return {
    url: liveUrl,
    adminUrl: site.admin_url || `https://app.netlify.com/sites/${site.name}`,
    siteId: site.id,
    siteName: site.name,
    deployId: deploy?.id || null,
    deployState: pub.state || 'ready',
    public: true,
    zipBuffer,
  };
}
