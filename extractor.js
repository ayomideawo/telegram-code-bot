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
          'Mozilla/5.0 (compatible; CodeExtractorBot/1.0; +https://github.com/)',
        accept: '*/*',
      },
      redirect: 'follow',
      signal: controller.signal,
    });

    const contentType = response.headers.get('content-type') || '';
    const finalUrl = response.url || urlStr;

    const declared = Number(response.headers.get('content-length') || 0);
    if (declared && declared > maxBytes) {
      throw new Error(
        `Response too large (${formatBytes(declared)} > ${formatBytes(maxBytes)})`
      );
    }

    // Stream-read with a hard cap
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(
          `Response too large (exceeded ${formatBytes(maxBytes)} limit)`
        );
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

export function extractFromHtml(html, baseUrl) {
  const $ = cheerio.load(html);

  const inlineScripts = [];
  $('script').each((_i, el) => {
    const src = $(el).attr('src');
    if (src) return; // linked, handled separately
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
    const cls = (
      (codeEl.attr('class') || '') +
      ' ' +
      ($(el).attr('class') || '')
    ).toLowerCase();
    const langMatch =
      cls.match(/language-([\w-]+)/) || cls.match(/lang-([\w-]+)/);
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

export function combineScripts(scripts) {
  if (!scripts.length) return null;
  return scripts
    .map(
      (s, i) =>
        `/* ============= Inline script #${i + 1} ============= */\n\n${s}`
    )
    .join('\n\n');
}

export function combineStyles(styles) {
  if (!styles.length) return null;
  return styles
    .map(
      (s, i) =>
        `/* ============= Inline style #${i + 1} ============= */\n\n${s}`
    )
    .join('\n\n');
}

export function combineCodeBlocks(blocks) {
  if (!blocks.length) return null;
  return blocks
    .map(
      (b, i) =>
        `/* ============= Code block #${i + 1} (${b.lang}) ============= */\n\n${b.content}`
    )
    .join('\n\n');
}

export function formatSummary({ page, extracted }) {
  const esc = (s) =>
    String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');

  const lines = page.text.split('\n').length;

  const parts = [];
  parts.push(`✅ <b>Fetched</b> <code>${esc(page.finalUrl)}</code>`);
  parts.push('');
  parts.push(`📊 <b>Page stats</b>`);
  parts.push(`• Status: <code>${page.status}</code>`);
  parts.push(`• Type: <code>${esc(page.contentType || 'unknown')}</code>`);
  parts.push(`• Size: <code>${formatBytes(page.sizeBytes)}</code>`);
  parts.push(`• Lines: <code>${lines.toLocaleString()}</code>`);
  parts.push('');

  if (extracted) {
    parts.push(`🔍 <b>Extracted</b>`);
    parts.push(`• Inline scripts: <code>${extracted.inlineScripts.length}</code>`);
    parts.push(`• Inline styles: <code>${extracted.inlineStyles.length}</code>`);
    parts.push(`• Code blocks: <code>${extracted.codeBlocks.length}</code>`);
    parts.push(`• Linked CSS: <code>${extracted.linkedStyles.length}</code>`);
    parts.push(`• Linked JS: <code>${extracted.linkedScripts.length}</code>`);
  }

  return parts.join('\n');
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
  if (msg.includes('too large')) {
    return err.message;
  }
  return err?.message || 'Unknown error';
}
