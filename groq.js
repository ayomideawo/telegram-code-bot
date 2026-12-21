const GROQ_BASE = 'https://api.groq.com/openai/v1';
const GROQ_URL = `${GROQ_BASE}/chat/completions`;

export function isGroqEnabled() {
  return Boolean(process.env.GROQ_API_KEY);
}

/* ============================================================
   Live model discovery (prevents dead-model errors)
   ============================================================ */

let cachedModels = null;
let cachedModelsAt = 0;
const MODEL_CACHE_MS = 5 * 60 * 1000;

async function getAvailableModels(apiKey) {
  if (cachedModels && Date.now() - cachedModelsAt < MODEL_CACHE_MS) {
    return cachedModels;
  }

  try {
    const res = await fetch(`${GROQ_BASE}/models`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(15000),
    });

    if (!res.ok) return cachedModels || [];

    const payload = await res.json();
    const ids = Array.isArray(payload?.data)
      ? payload.data.map((m) => m.id).filter(Boolean)
      : [];

    cachedModels = ids;
    cachedModelsAt = Date.now();
    return ids;
  } catch {
    return cachedModels || [];
  }
}

const PREFERRED_MODELS = [
  process.env.GROQ_MODEL,
  'openai/gpt-oss-120b',
  'openai/gpt-oss-20b',
  'qwen/qwen3.8-27b',
  'qwen/qwen3.6-27b',
].filter(Boolean);

async function resolveModelCandidates(apiKey) {
  const live = await getAvailableModels(apiKey);

  if (live.length > 0) {
    const preferredLive = PREFERRED_MODELS.filter((m) => live.includes(m));
    if (preferredLive.length > 0) return preferredLive;
    return live.slice(0, 5);
  }

  // If /models failed, still try preferred list
  return PREFERRED_MODELS;
}

/* ============================================================
   Low-level Groq call
   ============================================================ */

async function callGroq(model, messages, { temperature = 0.6, maxTokens = 900 } = {}) {
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) throw new Error('GROQ_API_KEY is not configured');

  const response = await fetch(GROQ_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model,
      messages,
      temperature,
      max_tokens: maxTokens,
    }),
    signal: AbortSignal.timeout(Number(process.env.GROQ_TIMEOUT_MS || 45000)),
  });

  const payload = await response.json().catch(() => ({}));

  if (!response.ok) {
    const msg =
      payload?.error?.message ||
      payload?.message ||
      `Groq error ${response.status}`;
    const err = new Error(msg);
    err.status = response.status;
    throw err;
  }

  const text = payload?.choices?.[0]?.message?.content?.trim();
  if (!text) throw new Error('Groq returned an empty response');
  return text;
}

function isModelUnavailableError(err) {
  const msg = String(err?.message || '').toLowerCase();
  return (
    err?.status === 404 ||
    msg.includes('does not exist') ||
    msg.includes('not have access') ||
    msg.includes('model_not_found') ||
    msg.includes('decommissioned') ||
    msg.includes('deprecated')
  );
}

/* ============================================================
   Public API with live fallback
   ============================================================ */

export async function askGroq(messages, opts = {}) {
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) throw new Error('GROQ_API_KEY is not configured');

  const candidates = await resolveModelCandidates(apiKey);
  let lastError = null;

  for (const model of candidates) {
    try {
      return await callGroq(model, messages, opts);
    } catch (err) {
      lastError = err;

      if (isModelUnavailableError(err)) {
        console.warn(`⚠️ Groq model "${model}" unavailable, trying next...`);
        continue;
      }

      throw err;
    }
  }

  throw lastError || new Error('No Groq models available');
}

export async function askGroqQuick(
  question,
  systemPrompt = 'You are a helpful assistant for a Nigerian Telegram audience. Be concise, practical, and use plain text with ₦ for naira.'
) {
  return askGroq([
    { role: 'system', content: systemPrompt },
    { role: 'user', content: question },
  ]);
}

/* ============================================================
   JSON extraction
   ============================================================ */

function parseJsonFromText(text) {
  const raw = String(text || '').trim();
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : raw;

  try {
    return JSON.parse(candidate);
  } catch {
    const start = candidate.indexOf('{');
    const end = candidate.lastIndexOf('}');
    if (start !== -1 && end > start) {
      try {
        return JSON.parse(candidate.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

/* ============================================================
   Linked asset fetching
   ============================================================ */

async function fetchTextAsset(url, maxBytes = 250 * 1024) {
  try {
    const res = await fetch(url, {
      headers: {
        'user-agent': 'Mozilla/5.0 (compatible; FetchBot/2.0)',
        accept: '*/*',
      },
      signal: AbortSignal.timeout(10000),
    });

    if (!res.ok) return null;

    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (
      ct.startsWith('image/') ||
      ct.startsWith('video/') ||
      ct.startsWith('audio/')
    ) {
      return null;
    }

    const text = await res.text();
    return text.length > maxBytes ? text.slice(0, maxBytes) : text;
  } catch {
    return null;
  }
}

async function collectLinkedAssets({ linkedStyles = [], linkedScripts = [] }) {
  const styles = [];
  const scripts = [];

  for (const url of linkedStyles.slice(0, 5)) {
    const content = await fetchTextAsset(url);
    if (content?.trim()) styles.push({ url, content });
  }

  for (const url of linkedScripts.slice(0, 5)) {
    const content = await fetchTextAsset(url);
    if (content?.trim()) scripts.push({ url, content });
  }

  return { styles, scripts };
}

/* ============================================================
   Deterministic fallback rebuild
   ============================================================ */

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function buildStandaloneFallback({
  finalUrl,
  html,
  inlineStyles = [],
  inlineScripts = [],
  linkedStylesData = [],
  linkedScriptsData = [],
  title = 'Rebuilt Website',
}) {
  let out = String(html || '');

  if (!/<base\s/i.test(out)) {
    const baseTag = `<base href="${finalUrl}">`;
    if (/<head[^>]*>/i.test(out)) {
      out = out.replace(/<head[^>]*>/i, (m) => `${m}\n  ${baseTag}`);
    } else {
      out = `${baseTag}\n${out}`;
    }
  }

  let extraCss = [];
  for (const { url, content } of linkedStylesData) {
    const hrefPattern = new RegExp(
      `<link[^>]+href=["'][^"']*${escapeRegExp(
        url.split('/').pop() || ''
      )}[^"']*["'][^>]*>`,
      'i'
    );

    if (hrefPattern.test(out)) {
      out = out.replace(
        hrefPattern,
        `<style data-source="${url}">\n${content}\n</style>`
      );
    } else {
      extraCss.push(content);
    }
  }

  let extraJs = [];
  for (const { url, content } of linkedScriptsData) {
    const srcPattern = new RegExp(
      `<script[^>]+src=["'][^"']*${escapeRegExp(
        url.split('/').pop() || ''
      )}[^"']*["'][^>]*>\\s*</script>`,
      'i'
    );

    if (srcPattern.test(out)) {
      out = out.replace(
        srcPattern,
        `<script data-source="${url}">\n${content}\n</script>`
      );
    } else {
      extraJs.push(content);
    }
  }

  const cssBlocks = [...inlineStyles, ...extraCss]
    .map((c, i) => `/* ===== Inline Style #${i + 1} ===== */\n${c}`)
    .join('\n\n');

  if (cssBlocks.trim()) {
    const styleTag = `<style data-inlined="true">\n${cssBlocks}\n</style>`;
    if (/<\/head>/i.test(out)) {
      out = out.replace(/<\/head>/i, `  ${styleTag}\n</head>`);
    } else {
      out = `${styleTag}\n${out}`;
    }
  }

  const jsBlocks = [...inlineScripts, ...extraJs]
    .map((c, i) => `/* ===== Inline Script #${i + 1} ===== */\n${c}`)
    .join('\n\n');

  if (jsBlocks.trim()) {
    const scriptTag = `<script data-inlined="true">\n${jsBlocks}\n</script>`;
    if (/<\/body>/i.test(out)) {
      out = out.replace(/<\/body>/i, `  ${scriptTag}\n</body>`);
    } else {
      out = `${out}\n${scriptTag}`;
    }
  }

  return {
    title,
    indexHtml: out,
    stylesCss: '',
    appJs: '',
    usedAi: false,
  };
}

/* ============================================================
   Groq AI website rebuild
   ============================================================ */

export async function rebuildWebsiteWithGroq({
  finalUrl,
  title,
  html,
  inlineStyles = [],
  inlineScripts = [],
  linkedStyles = [],
  linkedScripts = [],
}) {
  const { styles: linkedStylesData, scripts: linkedScriptsData } =
    await collectLinkedAssets({ linkedStyles, linkedScripts });

  const fallback = buildStandaloneFallback({
    finalUrl,
    html,
    inlineStyles,
    inlineScripts,
    linkedStylesData,
    linkedScriptsData,
    title: title || 'Rebuilt Website',
  });

  if (!isGroqEnabled()) {
    return {
      ...fallback,
      aiNote: 'Groq key not set — used local standalone rebuild',
    };
  }

  const MAX_CHARS = Number(process.env.GROQ_REBUILD_MAX_CHARS || 42000);

  const combinedCss = [
    ...inlineStyles,
    ...linkedStylesData.map((x) => `/* ${x.url} */\n${x.content}`),
  ].join('\n\n');

  const combinedJs = [
    ...inlineScripts,
    ...linkedScriptsData.map((x) => `/* ${x.url} */\n${x.content}`),
  ].join('\n\n');

  const packagedHtml = fallback.indexHtml;

  if (packagedHtml.length + combinedCss.length + combinedJs.length > MAX_CHARS) {
    return {
      ...fallback,
      aiNote: 'Page too large for AI rewrite — used clean standalone assembly',
    };
  }

  const systemPrompt = `You are an expert front-end engineer.
Rebuild the provided scraped website into a clean, self-contained deployable static site.
Return ONLY valid JSON with this exact shape:
{
  "title": "short page title",
  "indexHtml": "<!DOCTYPE html>...</html>",
  "stylesCss": "css text or empty string",
  "appJs": "js text or empty string"
}
Rules:
- Keep the original layout, text, colours, sections and functionality as close as possible.
- Keep <base href="${finalUrl}"> so original images/fonts still load.
- Move inline/external CSS into stylesCss and reference it with <link rel="stylesheet" href="styles.css">.
- Move JS into appJs and reference it with <script src="app.js"></script> before </body>.
- If there is no CSS or JS, return "" for that field.
- Do not use markdown fences. Return raw JSON only.`;

  const userPrompt = `Target URL: ${finalUrl}
Title: ${title || '(none)'}

--- HTML ---
${packagedHtml.slice(0, 24000)}

--- CSS ---
${combinedCss.slice(0, 9000)}

--- JS ---
${combinedJs.slice(0, 9000)}
`;

  try {
    const responseText = await askGroq(
      [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      { temperature: 0.2, maxTokens: 4000 }
    );

    const parsed = parseJsonFromText(responseText);

    if (
      parsed &&
      typeof parsed.indexHtml === 'string' &&
      parsed.indexHtml.toLowerCase().includes('<html')
    ) {
      return {
        title: parsed.title || title || 'Rebuilt Website',
        indexHtml: parsed.indexHtml,
        stylesCss: typeof parsed.stylesCss === 'string' ? parsed.stylesCss : '',
        appJs: typeof parsed.appJs === 'string' ? parsed.appJs : '',
        usedAi: true,
        aiNote: 'Rebuilt with Groq AI',
      };
    }

    return {
      ...fallback,
      aiNote: 'AI response was not valid JSON — used fallback rebuild',
    };
  } catch (err) {
    return {
      ...fallback,
      aiNote: `Groq rebuild failed (${err?.message || 'unknown'}) — used fallback`,
    };
  }
}
