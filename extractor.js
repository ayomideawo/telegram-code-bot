import * as cheerio from 'cheerio';

const URL_RE = /https?:\/\/[^\s<>"'`]+/i;

export function extractFirstUrl(text) {
  const m = String(text || '').match(URL_RE);
  return m ? m[0].replace(/[.,;:!?)]+$/, '') : null;
}

export function isPrivateHost(urlStr) {
  try {
    const url = new URL(urlStr);
    const h = url.hostname.toLowerCase();

    if (h === 'localhost' || h === '::1' || h === '0.0.0.0') return true;

    const m = h.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
    if (m) {
      const [a, b] = m.slice(1).map(Number);
      if (a === 10) return true;
      if (a === 172 && b >= 16 && b <= 31) return true;
      if (a === 192 && b === 168) return true;
      if (a === 169 && b === 254) return true;
      if (a === 127) return true;
      if (a === 0) return true;
    }

    if (h.startsWith('[')) {
      const inner = h.slice(1, -1);
      if (inner === '::1') return true;
      if (inner.startsWith('fc') || inner.startsWith('fd')) return true;
      if (inner.startsWith('fe80')) return true;
    }

    return false;
  } catch {
    return true;
  }
}

export function validateUrl(urlStr) {
  try {
    const url = new URL(urlStr);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return { ok: false, reason: 'Only http:// and https:// URLs are supported' };
    }
    if (isPrivateHost(urlStr)) {
      return { ok: false, reason: 'Private / internal URLs are not allowed' };
    }
    return { ok: true, url };
  } catch {
    return { ok: false, reason: 'Invalid URL' };
  }
}

export async function fetchPage(urlStr, { timeoutMs = 30000, maxBytes = 5 * 1024 * 1024 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(urlStr, {
      headers: {
        'user-agent':
          'Mozilla/5.0 (compatible; FetchBot/2.0; +https://t.me/Xitexee)',
        accept:
          'text/html,application/xhtml+xml,application/xml;q=0.9,application/json;q=0.8,*/*;q=0.7',
        'accept-language': 'en-US,en;q=0.9',
      },
      redirect: 'follow',
      signal: controller.signal,
    });

    const contentType = response.headers.get('content-type') || '';
    const finalUrl = response.url || urlStr;

    const declared = Number(response.headers.get('content-length') || 0);
    if (declared && declared > maxBytes) {
      throw new Error(`Response too large (${formatBytes(declared)} > ${formatBytes(maxBytes)})`);
    }

    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`Response too large (exceeded ${formatBytes(maxBytes)} limit)`);
      }
      chunks.push(value);
    }

    const buffer = Buffer.concat(chunks.map((c) => Buffer.from(c)));
    const text = buffer.toString('utf8');

    return {
      ok: response.ok,
      status: response.status,
      statusText: response.statusText,
      contentType,
      finalUrl,
      text,
      sizeBytes: buffer.length,
    };
  } finally {
    clearTimeout(timer);
  }
}

/* ============================================================
   HTML extraction (raw)
   ============================================================ */

export function extractFromHtml(html, baseUrl) {
  const $ = cheerio.load(html);

  const inlineScripts = [];
  $('script').each((_i, el) => {
    const src = $(el).attr('src');
    if (src) return;
    const content = ($(el).html() || '').trim();
    if (content) inlineScripts.push(content);
  });

  const inlineStyles = [];
  $('style').each((_i, el) => {
    const content = ($(el).html() || '').trim();
    if (content) inlineStyles.push(content);
  });

  const codeBlocks = [];
  $('pre').each((_i, el) => {
    const codeEl = $(el).find('code').first();
    const content = codeEl.length ? codeEl.text() : $(el).text();
    const cls = ((codeEl.attr('class') || '') + ' ' + ($(el).attr('class') || '')).toLowerCase();
    const langMatch = cls.match(/language-([\w-]+)/) || cls.match(/lang-([\w-]+)/);
    if (content.trim()) {
      codeBlocks.push({
        lang: langMatch ? langMatch[1] : 'plaintext',
        content: content.trim(),
      });
    }
  });

  const linkedStyles = [];
  $('link[rel="stylesheet"]').each((_i, el) => {
    const href = $(el).attr('href');
    if (href) linkedStyles.push(resolveUrl(href, baseUrl));
  });

  const linkedScripts = [];
  $('script[src]').each((_i, el) => {
    const src = $(el).attr('src');
    if (src) linkedScripts.push(resolveUrl(src, baseUrl));
  });

  return { inlineScripts, inlineStyles, codeBlocks, linkedStyles, linkedScripts };
}

function resolveUrl(href, base) {
  try {
    return new URL(href, base).href;
  } catch {
    return href;
  }
}

/* ============================================================
   Page analysis (FETCH v2.0 core)
   ============================================================ */

export function analyzePage(html) {
  const $ = cheerio.load(html);

  const title = $('title').first().text().trim() || null;
  const description = $('meta[name="description"]').attr('content')?.trim() || null;
  const generator = $('meta[name="generator"]').attr('content')?.trim() || null;
  const ogTitle = $('meta[property="og:title"]').attr('content')?.trim() || null;
  const ogImage = $('meta[property="og:image"]').attr('content')?.trim() || null;
  const language = $('html').attr('lang')?.trim() || null;
  const viewport = $('meta[name="viewport"]').attr('content')?.trim() || null;
  const favicon = $('link[rel="icon"], link[rel="shortcut icon"]').first().attr('href') || null;

  return {
    title,
    description,
    generator,
    ogTitle,
    ogImage,
    language,
    viewport,
    favicon,
    frameworks: detectFrameworks(html),
  };
}

export function detectFrameworks(html) {
  const found = [];
  const h = html.toLowerCase();

  const checks = [
    ['React', ['data-reactroot', '__react', 'react.development.js', 'react.production.min.js', 'react-dom']],
    ['Next.js', ['__next_data__', '/_next/']],
    ['Vue', ['__vue__', 'vue.min.js', 'vue@', 'data-v-']],
    ['Nuxt', ['__nuxt__', '/_nuxt/']],
    ['Angular', ['ng-version', 'ng-app', 'angular.min.js']],
    ['Svelte', ['__svelte', 'sveltekit']],
    ['Tailwind', ['cdn.tailwindcss.com', 'tailwindcss']],
    ['Bootstrap', ['bootstrap.min.css', 'bootstrap.min.js', 'bootstrap.css']],
    ['jQuery', ['jquery.min.js', 'jquery.js', 'code.jquery.com']],
    ['WordPress', ['wp-content', 'wp-json', 'wp-includes']],
    ['Webflow', ['webflow.css', 'webflow.js', 'data-wf-page']],
    ['Wix', ['wix.com', 'wixsite']],
    ['Squarespace', ['squarespace']],
    ['Astro', ['astro-island']],
    ['Shopify', ['cdn.shopify.com', 'shopify']],
    ['Cloudflare', ['cdn-cgi', 'cloudflare']],
  ];

  for (const [name, signals] of checks) {
    if (signals.some((s) => h.includes(s))) found.push(name);
  }

  return found;
}

export function analyzeObfuscation(jsCode) {
  const text = String(jsCode || '');

  const base64Count = (text.match(/[A-Za-z0-9+/]{30,}={0,2}/g) || []).length;
  const hexCount = (text.match(/\\x[0-9a-fA-F]{2}/g) || []).length;
  const unicodeCount = (text.match(/\\u[0-9a-fA-F]{4}/g) || []).length;
  const hasObfuscatorIo = /_0x[0-9a-f]{4,}/i.test(text);
  const evalCount = (text.match(/\beval\s*\(/g) || []).length;
  const debuggerCount = (text.match(/\bdebugger\b/g) || []).length;
  const fromCharCodeCount = (text.match(/String\.fromCharCode\s*\(/g) || []).length;

  return {
    base64Count,
    hexCount,
    unicodeCount,
    hasObfuscatorIo,
    evalCount,
    debuggerCount,
    fromCharCodeCount,
    suspicious:
      base64Count + hexCount + unicodeCount + evalCount + debuggerCount > 5 ||
      hasObfuscatorIo,
  };
}

export function isMinified(jsCode) {
  if (!jsCode || jsCode.length < 100) return false;
  const lines = jsCode.split('\n').length;
  const avgLineLen = jsCode.length / lines;
  return avgLineLen > 200 || (lines <= 3 && jsCode.length > 500);
}

export function extractAllUrls(html, baseUrl) {
  const $ = cheerio.load(html);
  const urls = new Set();

  $('[href]').each((_i, el) => {
    const h = $(el).attr('href');
    if (
      h &&
      !h.startsWith('#') &&
      !h.startsWith('javascript:') &&
      !h.startsWith('mailto:') &&
      !h.startsWith('tel:')
    ) {
      try { urls.add(new URL(h, baseUrl).href); } catch {}
    }
  });
  $('[src]').each((_i, el) => {
    const s = $(el).attr('src');
    if (s) {
      try { urls.add(new URL(s, baseUrl).href); } catch {}
    }
  });
  $('link[href]').each((_i, el) => {
    const h = $(el).attr('href');
    if (h) {
      try { urls.add(new URL(h, baseUrl).href); } catch {}
    }
  });

  return Array.from(urls);
}

/* ============================================================
   Combine / format helpers
   ============================================================ */

export function combineScripts(scripts) {
  if (!scripts.length) return null;
  return scripts.map((s, i) => `/* ============= Inline script #${i + 1} ============= */\n\n${s}`).join('\n\n');
}

export function combineStyles(styles) {
  if (!styles.length) return null;
  return styles.map((s, i) => `/* ============= Inline style #${i + 1} ============= */\n\n${s}`).join('\n\n');
}

export function combineCodeBlocks(blocks) {
  if (!blocks.length) return null;
  return blocks
    .map((b, i) => `/* ============= Code block #${i + 1} (${b.lang}) ============= */\n\n${b.content}`)
    .join('\n\n');
}

export function formatBytes(bytes) {
  const n = Number(bytes || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

export function filenameFromUrl(urlStr, ext, suffix = '') {
  try {
    const url = new URL(urlStr);
    const host = url.hostname.replace(/^www\./, '');
    const pathPart = url.pathname
      .replace(/\/+$/, '')
      .replace(/[^a-z0-9]+/gi, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40);
    const base = [host, pathPart].filter(Boolean).join('-').slice(0, 60);
    return `${base || 'page'}${suffix ? '-' + suffix : ''}.${ext}`;
  } catch {
    return `page${suffix ? '-' + suffix : ''}.${ext}`;
  }
}

export function guessExtension(contentType) {
  const ct = String(contentType || '').toLowerCase();
  if (ct.includes('json')) return 'json';
  if (ct.includes('xml')) return 'xml';
  if (ct.includes('javascript')) return 'js';
  if (ct.includes('css')) return 'css';
  if (ct.includes('csv')) return 'csv';
  if (ct.includes('markdown')) return 'md';
  if (ct.includes('plain')) return 'txt';
  return 'bin';
}

export function friendlyError(err) {
  const msg = String(err?.message || '').toLowerCase();
  if (err?.name === 'AbortError' || msg.includes('timeout') || msg.includes('aborted')) {
    return 'Site took too long to respond. It may be slow or blocking bots.';
  }
  if (msg.includes('getaddrinfo') || msg.includes('enotfound')) {
    return 'Could not find that site. Double-check the URL.';
  }
  if (msg.includes('ssl') || msg.includes('certificate')) {
    return 'SSL certificate error on that site.';
  }
  if (msg.includes('too large')) return err.message;
  return err?.message || 'Unknown error';
}
