import 'dotenv/config';
import express from 'express';
import { Bot, InputFile, webhookCallback, GrammyError, HttpError } from 'grammy';
import {
  extractFirstUrl,
  validateUrl,
  fetchPage,
  extractFromHtml,
  combineScripts,
  combineStyles,
  combineCodeBlocks,
  formatSummary,
  formatBytes,
  filenameFromUrl,
  guessExtension,
  friendlyError,
} from './extractor.js';

/* ============================================================
   Config
   ============================================================ */

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const PORT = Number(process.env.PORT || 3000);
const WEBHOOK_URL =
  process.env.WEBHOOK_URL ||
  (process.env.RENDER_EXTERNAL_URL
    ? `${process.env.RENDER_EXTERNAL_URL}/webhook`
    : '');
const USE_WEBHOOK = Boolean(WEBHOOK_URL);

const MAX_BYTES = Number(process.env.MAX_HTML_MB || 5) * 1024 * 1024;
const TIMEOUT_MS = Number(process.env.FETCH_TIMEOUT_SEC || 30) * 1000;

const ALLOWED_USERS = process.env.ALLOWED_USERS
  ? new Set(
      process.env.ALLOWED_USERS.split(',')
        .map((s) => Number(s.trim()))
        .filter(Boolean)
    )
  : null;

if (!BOT_TOKEN) {
  console.error('❌ TELEGRAM_BOT_TOKEN is required in .env');
  process.exit(1);
}

const bot = new Bot(BOT_TOKEN);

/* ============================================================
   Tiny helpers
   ============================================================ */

const rateLimits = new Map();
const RATE_LIMIT_MS = 8000;

function getRateLimitRemaining(userId) {
  const now = Date.now();
  const last = rateLimits.get(userId) || 0;
  if (now - last < RATE_LIMIT_MS) return RATE_LIMIT_MS - (now - last);
  rateLimits.set(userId, now);
  if (rateLimits.size > 2000) rateLimits.clear();
  return 0;
}

async function editOrReply(ctx, statusMsg, text, opts = {}) {
  const base = { parse_mode: 'HTML', disable_web_page_preview: true, ...opts };
  try {
    await ctx.api.editMessageText(ctx.chat.id, statusMsg.message_id, text, base);
  } catch {
    try {
      await ctx.reply(text, base);
    } catch {
      await ctx.reply(text.replace(/<[^>]+>/g, ''));
    }
  }
}

async function sendFile(ctx, buffer, filename, caption) {
  return ctx.replyWithDocument(new InputFile(buffer, filename), {
    caption: caption ? caption.slice(0, 1024) : undefined,
  });
}

/* ============================================================
   Start message (no commands listed)
   ============================================================ */

bot.command('start', async (ctx) => {
  await ctx.reply(
    `🔗 Paste any website link and I will extract its code.`
  );
});

/* ============================================================
   Message handler — URL only
   ============================================================ */

bot.on('message:text', async (ctx) => {
  const text = ctx.message.text.trim();
  if (text.startsWith('/')) return;

  if (ALLOWED_USERS && !ALLOWED_USERS.has(ctx.from.id)) {
    await ctx.reply('⛔ You are not authorized to use this bot.');
    return;
  }

  const url = extractFirstUrl(text);
  if (!url) {
    await ctx.reply(
      `🔗 Please paste a website link (e.g. https://example.com) to extract its code.`
    );
    return;
  }

  await handleUrl(ctx, url);
});

/* ============================================================
   Core URL handler
   ============================================================ */

async function handleUrl(ctx, urlStr) {
  const userId = ctx.from?.id || ctx.chat.id;

  const wait = getRateLimitRemaining(userId);
  if (wait > 0) {
    await ctx.reply(
      `⏳ Slow down a bit — try again in ${Math.ceil(wait / 1000)}s.`
    );
    return;
  }

  const statusMsg = await ctx.reply('⏳ Fetching...');

  try {
    const validation = validateUrl(urlStr);
    if (!validation.ok) {
      await editOrReply(ctx, statusMsg, `❌ ${validation.reason}`);
      return;
    }

    await editOrReply(ctx, statusMsg, '⏳ Fetching page...');
    const page = await fetchPage(urlStr, { timeoutMs: TIMEOUT_MS, maxBytes: MAX_BYTES });

    if (!page.ok) {
      await editOrReply(
        ctx,
        statusMsg,
        `❌ Server responded with <code>${page.status} ${page.statusText}</code>`
      );
      return;
    }

    const ctLower = page.contentType.toLowerCase();
    const isHtml =
      ctLower.includes('html') ||
      ctLower.includes('xml') ||
      /^\s*<(!doctype|html)/i.test(page.text);

    /* ----- Non-HTML branch ----- */
    if (!isHtml) {
      const isBinary =
        ctLower.startsWith('image/') ||
        ctLower.startsWith('video/') ||
        ctLower.startsWith('audio/');

      if (isBinary) {
        await editOrReply(
          ctx,
          statusMsg,
          `❌ That URL points to a <b>${ctLower.split('/')[0]}</b> file.\nI can only extract code from text / HTML pages.`
        );
        return;
      }

      await editOrReply(
        ctx,
        statusMsg,
        `📄 <b>Fetched non-HTML content</b>\n• Type: <code>${page.contentType || 'unknown'}</code>\n• Size: <code>${formatBytes(page.sizeBytes)}</code>`
      );

      const ext = guessExtension(page.contentType);
      await sendFile(
        ctx,
        Buffer.from(page.text, 'utf8'),
        filenameFromUrl(page.finalUrl, ext),
        `Content-Type: ${page.contentType}\nSize: ${formatBytes(page.sizeBytes)}`
      );
      return;
    }

    /* ----- HTML branch ----- */
    const extracted = extractFromHtml(page.text, page.finalUrl);

    const summary = formatSummary({ page, extracted });
    await editOrReply(ctx, statusMsg, summary);

    // HTML file
    await sendFile(
      ctx,
      Buffer.from(page.text, 'utf8'),
      filenameFromUrl(page.finalUrl, 'html'),
      `📄 Full HTML source — ${formatBytes(page.sizeBytes)}, ${page.text.split('\n').length.toLocaleString()} lines`
    );

    // Inline scripts
    if (extracted.inlineScripts.length) {
      const combined = combineScripts(extracted.inlineScripts);
      await sendFile(
        ctx,
        Buffer.from(combined, 'utf8'),
        filenameFromUrl(page.finalUrl, 'js', 'inline-scripts'),
        `📜 ${extracted.inlineScripts.length} inline script(s)`
      );
    }

    // Inline styles
    if (extracted.inlineStyles.length) {
      const combined = combineStyles(extracted.inlineStyles);
      await sendFile(
        ctx,
        Buffer.from(combined, 'utf8'),
        filenameFromUrl(page.finalUrl, 'css', 'inline-styles'),
        `🎨 ${extracted.inlineStyles.length} inline style(s)`
      );
    }

    // Code blocks
    if (extracted.codeBlocks.length) {
      const combined = combineCodeBlocks(extracted.codeBlocks);

      if (combined.length <= 3800) {
        try {
          await ctx.reply(
            `<b>🧩 Code blocks (${extracted.codeBlocks.length})</b>\n\n<pre>${escapeHtml(combined)}</pre>`,
            { parse_mode: 'HTML' }
          );
        } catch {
          await ctx.reply(combined);
        }
      } else {
        await sendFile(
          ctx,
          Buffer.from(combined, 'utf8'),
          filenameFromUrl(page.finalUrl, 'txt', 'code-blocks'),
          `🧩 ${extracted.codeBlocks.length} code block(s)`
        );
      }
    }

    // Linked resources list
    if (extracted.linkedStyles.length || extracted.linkedScripts.length) {
      const lines = [];
      if (extracted.linkedStyles.length) {
        lines.push('<b>🎨 Linked CSS:</b>');
        extracted.linkedStyles.slice(0, 10).forEach((l) => lines.push(`• <code>${escapeHtml(l)}</code>`));
        if (extracted.linkedStyles.length > 10) {
          lines.push(`<i>... and ${extracted.linkedStyles.length - 10} more</i>`);
        }
      }
      if (extracted.linkedScripts.length) {
        if (lines.length) lines.push('');
        lines.push('<b>📜 Linked JS:</b>');
        extracted.linkedScripts.slice(0, 10).forEach((l) => lines.push(`• <code>${escapeHtml(l)}</code>`));
        if (extracted.linkedScripts.length > 10) {
          lines.push(`<i>... and ${extracted.linkedScripts.length - 10} more</i>`);
        }
      }

      if (lines.length) {
        await ctx.reply(lines.join('\n'), {
          parse_mode: 'HTML',
          disable_web_page_preview: true,
        });
      }
    }
  } catch (err) {
    console.error('handleUrl error:', err);
    await editOrReply(ctx, statusMsg, `❌ ${friendlyError(err)}`);
  }
}

function escapeHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/* ============================================================
   Error handler
   ============================================================ */

bot.catch((err) => {
  console.error(`Error handling update ${err.ctx?.update?.update_id}:`);
  if (err.error instanceof GrammyError) {
    console.error('GrammyError:', err.error.description);
  } else if (err.error instanceof HttpError) {
    console.error('HttpError:', err.error);
  } else {
    console.error('Unknown error:', err.error);
  }
});

/* ============================================================
   Boot
   ============================================================ */

async function main() {
  if (USE_WEBHOOK) {
    const app = express();
    app.use(express.json({ limit: '1mb' }));

    app.get('/', (_req, res) =>
      res.type('text').send('Telegram Code Extractor Bot is running ✅')
    );
    app.get('/health', (_req, res) =>
      res.json({ ok: true, timestamp: new Date().toISOString() })
    );

    app.use('/webhook', webhookCallback(bot, 'express'));

    await bot.init();
    await bot.api.setMyCommands([]).catch(() => {});
    await bot.api.setWebhook(WEBHOOK_URL, {
      drop_pending_updates: true,
      allowed_updates: ['message'],
    });
    console.log(`📡 Webhook set: ${WEBHOOK_URL}`);

    app.listen(PORT, () => {
      console.log(`🚀 Server listening on port ${PORT}`);
    });
  } else {
    console.log('🤖 Starting bot in polling mode...');
    await bot.api.setMyCommands([]).catch(() => {});
    await bot.api.deleteWebhook({ drop_pending_updates: true });
    await bot.start({
      drop_pending_updates: true,
      allowed_updates: ['message'],
    });
  }
}

main().catch((err) => {
  console.error('Fatal:', err);
  process.exit(1);
});
