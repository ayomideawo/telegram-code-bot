import 'dotenv/config';
import express from 'express';
import {
  Bot,
  InputFile,
  InlineKeyboard,
  webhookCallback,
  GrammyError,
  HttpError,
} from 'grammy';
import {
  extractFirstUrl,
  validateUrl,
  fetchPage,
  extractFromHtml,
  combineScripts,
  combineStyles,
  combineCodeBlocks,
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

// ---- Force-join channel config ----
const CHANNEL_USERNAME = (process.env.CHANNEL_USERNAME || 'Xitexee').replace(/^@/, '');
const CHANNEL_URL = process.env.CHANNEL_URL || `https://t.me/${CHANNEL_USERNAME}`;
const CHANNEL_ID = process.env.CHANNEL_ID || `@${CHANNEL_USERNAME}`;
const REQUIRE_JOIN = String(process.env.REQUIRE_JOIN ?? 'true').toLowerCase() !== 'false';

// ---- Channel notifications ----
const NOTIFY_ON_JOIN =
  String(process.env.NOTIFY_ON_JOIN ?? 'true').toLowerCase() !== 'false';
const NOTIFY_ON_VERIFY =
  String(process.env.NOTIFY_ON_VERIFY ?? 'false').toLowerCase() === 'true';

// ---- Owner WhatsApp button ----
function normalizeWhatsAppNumber(raw) {
  let digits = String(raw || '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.startsWith('0')) digits = '234' + digits.slice(1);
  return digits;
}

const WA_OWNER_NUMBER = normalizeWhatsAppNumber(
  process.env.OWNER_WHATSAPP || '07076059940'
);
const WA_OWNER_MESSAGE =
  process.env.OWNER_WHATSAPP_MESSAGE ||
  'Hello Xitexe 👋 I need help with the Code Extractor bot.';
const WA_OWNER_URL = WA_OWNER_NUMBER
  ? `https://wa.me/${WA_OWNER_NUMBER}?text=${encodeURIComponent(WA_OWNER_MESSAGE)}`
  : null;

if (!BOT_TOKEN) {
  console.error('❌ TELEGRAM_BOT_TOKEN is required');
  process.exit(1);
}

const bot = new Bot(BOT_TOKEN);

let channelChatId = null;
let botUsername = null;

/* ============================================================
   Style / branding
   ============================================================ */

const BRAND = {
  name: 'Xitexe Extractor',
  emoji: '🎬',
  footer: `\n\n━━━━━━━━━━━━━━\n📢 <a href="${CHANNEL_URL}">@${CHANNEL_USERNAME}</a>`,
};

const TEXTS = {
  start: `${BRAND.emoji} <b>${BRAND.name}</b>

🔗 <b>Paste any website link</b> and I'll pull the code out of it.

<b>What you get:</b>
▫️ 📄 Full HTML source
▫️ 📜 Inline JavaScript
▫️ 🎨 Inline CSS
▫️ 🧩 Code blocks
▫️ 🔗 Linked CSS/JS list

Just send a link to begin.${BRAND.footer}`,

  needUrl: `🔗 <b>Send me a website link</b>

Example: <code>https://example.com</code>${BRAND.footer}`,

  gate: `🔒 <b>Channel required</b>

To use <b>${BRAND.name}</b>, please join our channel first:

📢 <b>@${CHANNEL_USERNAME}</b>

Tap <b>Join Channel</b> below, then tap <b>I've joined — Verify</b>.`,

  verifying: `🔍 <b>Fetching page...</b>`,

  verified: `✅ <b>Verified!</b>

You can now paste any website link to extract its code.${BRAND.footer}`,
};

/* ============================================================
   Keyboard builders
   ============================================================ */

function addWhatsAppButton(kb) {
  if (WA_OWNER_URL) kb.url('💬 WhatsApp Owner', WA_OWNER_URL);
  return kb;
}

function buildStartKeyboard() {
  const kb = new InlineKeyboard();
  kb.url(`📢 @${CHANNEL_USERNAME}`, CHANNEL_URL);
  if (WA_OWNER_URL) kb.url('💬 WhatsApp Owner', WA_OWNER_URL);
  return kb;
}

function buildGateKeyboard() {
  const kb = new InlineKeyboard()
    .url(`📢 Join @${CHANNEL_USERNAME}`, CHANNEL_URL)
    .row()
    .text('✅ I have joined — Verify', 'verify_join');
  if (WA_OWNER_URL) kb.row().url('💬 WhatsApp Owner', WA_OWNER_URL);
  return kb;
}

function buildContactKeyboard() {
  const kb = new InlineKeyboard();
  if (WA_OWNER_URL) kb.url('💬 WhatsApp Owner', WA_OWNER_URL);
  kb.url(`📢 @${CHANNEL_USERNAME}`, CHANNEL_URL);
  return kb;
}

function buildVerifiedKeyboard() {
  return buildContactKeyboard();
}

function buildUseBotKeyboard() {
  if (!botUsername) return undefined;
  return new InlineKeyboard().url('🚀 Use Bot', `https://t.me/${botUsername}`);
}

/* ============================================================
   Helpers
   ============================================================ */

function escapeHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function displayNameOf(user) {
  if (!user) return 'User';
  const full = [user.first_name, user.last_name].filter(Boolean).join(' ').trim();
  return full || user.username || `User ${user.id}`;
}

function isTargetChannel(chat) {
  if (!chat) return false;
  if (channelChatId && chat.id === channelChatId) return true;
  if (
    chat.username &&
    CHANNEL_USERNAME &&
    chat.username.toLowerCase() === CHANNEL_USERNAME.toLowerCase()
  ) {
    return true;
  }
  return false;
}

const joinCache = new Map();
const JOIN_CACHE_TTL = 60 * 1000;

async function checkMembership(ctx) {
  const userId = ctx.from?.id;
  if (!userId) return { ok: false };

  const cached = joinCache.get(userId);
  if (cached && Date.now() - cached.ts < JOIN_CACHE_TTL) {
    return { ok: cached.ok };
  }

  try {
    const member = await ctx.api.getChatMember(CHANNEL_ID, userId);
    const ok =
      ['creator', 'administrator', 'member'].includes(member.status) ||
      (member.status === 'restricted' && member.is_member === true);
    joinCache.set(userId, { ok, ts: Date.now() });
    return { ok };
  } catch (err) {
    const desc = String(err?.description || err?.message || '').toLowerCase();
    console.warn(`⚠️ getChatMember failed (${CHANNEL_ID}): ${desc}`);

    if (
      desc.includes('chat_admin_required') ||
      desc.includes('chat not found') ||
      desc.includes('not enough rights')
    ) {
      return { ok: true };
    }

    if (desc.includes('member not found') || desc.includes('user not found')) {
      joinCache.set(userId, { ok: false, ts: Date.now() });
      return { ok: false };
    }

    return { ok: true };
  }
}

async function sendJoinGate(ctx) {
  await ctx.reply(TEXTS.gate, {
    parse_mode: 'HTML',
    reply_markup: buildGateKeyboard(),
    disable_web_page_preview: true,
  });
}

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
   Channel notifications
   ============================================================ */

async function postJoinNotification(api, user) {
  if (!NOTIFY_ON_JOIN) return;
  if (!user || user.is_bot) return;

  const name = displayNameOf(user);
  const usernameLine = user.username ? `\n🔗 @${user.username}` : '';

  let memberCount = null;
  try {
    memberCount = await api.getChatMemberCount(channelChatId ?? CHANNEL_ID);
  } catch {
    /* ignore */
  }

  const countLine = memberCount
    ? `\n\n📢 Channel now has <b>${memberCount.toLocaleString()}</b> member${
        memberCount === 1 ? '' : 's'
      }.`
    : '';

  const text =
    `🎉 <b>New member joined</b>\n\n` +
    `👤 <b>${escapeHtml(name)}</b>${usernameLine}` +
    countLine +
    `\n\n📢 <b>@${CHANNEL_USERNAME}</b>`;

  try {
    await api.sendMessage(channelChatId ?? CHANNEL_ID, text, {
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      reply_markup: buildUseBotKeyboard(),
    });
  } catch (err) {
    console.warn(
      '⚠️ Failed to send join notification:',
      err?.description || err?.message || err
    );
  }
}

const verifyNotified = new Set();

async function postVerifyNotification(api, user) {
  if (!NOTIFY_ON_VERIFY) return;
  if (!user || user.is_bot) return;

  const uid = user.id;
  if (verifyNotified.has(uid)) return;
  verifyNotified.add(uid);
  if (verifyNotified.size > 5000) verifyNotified.clear();

  const name = displayNameOf(user);
  const usernameLine = user.username ? `\n🔗 @${user.username}` : '';

  const text =
    `🚀 <b>User unlocked the bot</b>\n\n` +
    `👤 <b>${escapeHtml(name)}</b>${usernameLine}` +
    `\n\n📢 <b>@${CHANNEL_USERNAME}</b>`;

  try {
    await api.sendMessage(channelChatId ?? CHANNEL_ID, text, {
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      reply_markup: buildUseBotKeyboard(),
    });
  } catch (err) {
    console.warn(
      '⚠️ Failed to send verify notification:',
      err?.description || err?.message || err
    );
  }
}

/* ============================================================
   Gate middleware
   ============================================================ */

bot.use(async (ctx, next) => {
  if (ctx.callbackQuery) return next();
  if (ctx.chat?.type !== 'private') return next();
  if (!REQUIRE_JOIN) return next();

  const userId = ctx.from?.id;
  if (!userId) return next();

  if (ALLOWED_USERS && ALLOWED_USERS.has(userId)) return next();

  const { ok } = await checkMembership(ctx);
  if (ok) return next();

  await sendJoinGate(ctx);
});

/* ============================================================
   Channel join listener (chat_member update)
   ============================================================ */

bot.on('chat_member', async (ctx) => {
  const cm = ctx.update.chat_member;
  if (!cm) return;
  if (!isTargetChannel(cm.chat)) return;

  const oldStatus = cm.old_chat_member?.status;
  const newStatus = cm.new_chat_member?.status;
  const user = cm.new_chat_member?.user;

  if (!user) return;
  if (user.is_bot) return;

  const joined =
    newStatus === 'member' &&
    (oldStatus === 'left' || oldStatus === 'kicked');

  if (!joined) return;

  await postJoinNotification(ctx.api, user);
});

/* ============================================================
   Verify button
   ============================================================ */

bot.callbackQuery('verify_join', async (ctx) => {
  const userId = ctx.from?.id;
  if (userId) joinCache.delete(userId);

  const { ok } = await checkMembership(ctx);

  if (ok) {
    await ctx.answerCallbackQuery({ text: '✅ Verified!', show_alert: false });
    await ctx
      .editMessageText(TEXTS.verified, {
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        reply_markup: buildVerifiedKeyboard(),
      })
      .catch(() => {});
    if (userId) await postVerifyNotification(ctx.api, ctx.from);
  } else {
    await ctx.answerCallbackQuery({
      text: `❌ You haven't joined @${CHANNEL_USERNAME} yet. Please join first.`,
      show_alert: true,
    });
  }
});

/* ============================================================
   Commands
   ============================================================ */

bot.command('start', async (ctx) => {
  await ctx.reply(TEXTS.start, {
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    reply_markup: buildStartKeyboard(),
  });
});

/* ============================================================
   Message handler
   ============================================================ */

bot.on('message:text', async (ctx) => {
  const text = ctx.message.text.trim();
  if (text.startsWith('/')) return;

  const url = extractFirstUrl(text);
  if (!url) {
    await ctx.reply(TEXTS.needUrl, {
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      reply_markup: buildContactKeyboard(),
    });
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
      `⏳ Slow down a bit — try again in ${Math.ceil(wait / 1000)}s.`,
      { reply_markup: buildContactKeyboard() }
    );
    return;
  }

  const statusMsg = await ctx.reply(TEXTS.verifying, {
    parse_mode: 'HTML',
    disable_web_page_preview: true,
  });

  try {
    const validation = validateUrl(urlStr);
    if (!validation.ok) {
      await editOrReply(ctx, statusMsg, `❌ <b>${validation.reason}</b>`, {
        reply_markup: buildContactKeyboard(),
      });
      return;
    }

    const page = await fetchPage(urlStr, {
      timeoutMs: TIMEOUT_MS,
      maxBytes: MAX_BYTES,
    });

    if (!page.ok) {
      await editOrReply(
        ctx,
        statusMsg,
        `❌ <b>Site returned</b> <code>${page.status} ${page.statusText}</code>`,
        { reply_markup: buildContactKeyboard() }
      );
      return;
    }

    const ctLower = page.contentType.toLowerCase();
    const isHtml =
      ctLower.includes('html') ||
      ctLower.includes('xml') ||
      /^\s*<(!doctype|html)/i.test(page.text);

    /* ----- Non-HTML ----- */
    if (!isHtml) {
      const isBinary =
        ctLower.startsWith('image/') ||
        ctLower.startsWith('video/') ||
        ctLower.startsWith('audio/');

      if (isBinary) {
        await editOrReply(
          ctx,
          statusMsg,
          `❌ <b>That link points to a ${ctLower.split('/')[0]} file.</b>\n\nI only extract code from HTML / text pages.`,
          { reply_markup: buildContactKeyboard() }
        );
        return;
      }

      await editOrReply(
        ctx,
        statusMsg,
        `📄 <b>Fetched non-HTML content</b>\n\n▫️ Type: <code>${escapeHtml(
          page.contentType || 'unknown'
        )}</code>\n▫️ Size: <code>${formatBytes(page.sizeBytes)}</code>`,
        { reply_markup: buildContactKeyboard() }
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

    /* ----- HTML ----- */
    const extracted = extractFromHtml(page.text, page.finalUrl);
    const lines = page.text.split('\n').length;

    const summary =
      `✅ <b>Code Extracted</b>\n\n` +
      `🌐 <code>${escapeHtml(page.finalUrl)}</code>\n\n` +
      `📊 <b>Page</b>\n` +
      `▫️ Status: <code>${page.status}</code>\n` +
      `▫️ Size: <code>${formatBytes(page.sizeBytes)}</code>\n` +
      `▫️ Lines: <code>${lines.toLocaleString()}</code>\n\n` +
      `🔍 <b>Found</b>\n` +
      `▫️ 📜 Scripts: <code>${extracted.inlineScripts.length}</code>\n` +
      `▫️ 🎨 Styles: <code>${extracted.inlineStyles.length}</code>\n` +
      `▫️ 🧩 Code blocks: <code>${extracted.codeBlocks.length}</code>\n` +
      `▫️ 🔗 Linked CSS: <code>${extracted.linkedStyles.length}</code>\n` +
      `▫️ 🔗 Linked JS: <code>${extracted.linkedScripts.length}</code>` +
      BRAND.footer;

    await editOrReply(ctx, statusMsg, summary, {
      reply_markup: buildContactKeyboard(),
    });

    // 1. HTML file
    await sendFile(
      ctx,
      Buffer.from(page.text, 'utf8'),
      filenameFromUrl(page.finalUrl, 'html'),
      `📄 Full HTML source — ${formatBytes(page.sizeBytes)}, ${lines.toLocaleString()} lines`
    );

    // 2. Inline scripts
    if (extracted.inlineScripts.length) {
      await sendFile(
        ctx,
        Buffer.from(combineScripts(extracted.inlineScripts), 'utf8'),
        filenameFromUrl(page.finalUrl, 'js', 'inline-scripts'),
        `📜 ${extracted.inlineScripts.length} inline script(s)`
      );
    }

    // 3. Inline styles
    if (extracted.inlineStyles.length) {
      await sendFile(
        ctx,
        Buffer.from(combineStyles(extracted.inlineStyles), 'utf8'),
        filenameFromUrl(page.finalUrl, 'css', 'inline-styles'),
        `🎨 ${extracted.inlineStyles.length} inline style(s)`
      );
    }

    // 4. Code blocks
    if (extracted.codeBlocks.length) {
      const combined = combineCodeBlocks(extracted.codeBlocks);
      if (combined.length <= 3800) {
        try {
          await ctx.reply(
            `<b>🧩 Code blocks (${extracted.codeBlocks.length})</b>\n\n<pre>${escapeHtml(
              combined
            )}</pre>`,
            {
              parse_mode: 'HTML',
              reply_markup: buildContactKeyboard(),
            }
          );
        } catch {
          await ctx.reply(combined, { reply_markup: buildContactKeyboard() });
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

    // 5. Linked resources list
    if (extracted.linkedStyles.length || extracted.linkedScripts.length) {
      const lines2 = [];
      if (extracted.linkedStyles.length) {
        lines2.push('<b>🎨 Linked CSS:</b>');
        extracted.linkedStyles
          .slice(0, 10)
          .forEach((l) => lines2.push(`• <code>${escapeHtml(l)}</code>`));
        if (extracted.linkedStyles.length > 10) {
          lines2.push(
            `<i>... and ${extracted.linkedStyles.length - 10} more</i>`
          );
        }
      }
      if (extracted.linkedScripts.length) {
        if (lines2.length) lines2.push('');
        lines2.push('<b>📜 Linked JS:</b>');
        extracted.linkedScripts
          .slice(0, 10)
          .forEach((l) => lines2.push(`• <code>${escapeHtml(l)}</code>`));
        if (extracted.linkedScripts.length > 10) {
          lines2.push(
            `<i>... and ${extracted.linkedScripts.length - 10} more</i>`
          );
        }
      }
      if (lines2.length) {
        await ctx.reply(lines2.join('\n'), {
          parse_mode: 'HTML',
          disable_web_page_preview: true,
          reply_markup: buildContactKeyboard(),
        });
      }
    }
  } catch (err) {
    console.error('handleUrl error:', err);
    await editOrReply(
      ctx,
      statusMsg,
      `❌ <b>Couldn't fetch that link</b>\n\n${escapeHtml(friendlyError(err))}`,
      { reply_markup: buildContactKeyboard() }
    );
  }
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

async function resolveChannel() {
  botUsername = bot.botInfo?.username || null;
  try {
    const chat = await bot.api.getChat(CHANNEL_ID);
    channelChatId = chat.id;
    console.log(`📢 Channel resolved: ${CHANNEL_ID} → ${chat.id}`);
  } catch (err) {
    console.warn(
      `⚠️ Could not resolve channel ${CHANNEL_ID}: ${
        err?.description || err?.message || err
      }`
    );
  }
}

async function main() {
  if (USE_WEBHOOK) {
    const app = express();
    app.use(express.json({ limit: '1mb' }));

    app.get('/', (_req, res) =>
      res.type('text').send('Xitexe Extractor Bot is running ✅')
    );
    app.get('/health', (_req, res) =>
      res.json({ ok: true, timestamp: new Date().toISOString() })
    );

    app.use('/webhook', webhookCallback(bot, 'express'));

    await bot.init();
    await resolveChannel();
    await bot.api.setMyCommands([]).catch(() => {});
    await bot.api.setWebhook(WEBHOOK_URL, {
      drop_pending_updates: true,
      allowed_updates: ['message', 'callback_query', 'chat_member'],
    });
    console.log(`📡 Webhook set: ${WEBHOOK_URL}`);
    console.log(
      `🔒 Force-join: ${REQUIRE_JOIN ? 'ON' : 'OFF'} → ${CHANNEL_ID}`
    );
    console.log(
      `📣 Join notifications: ${NOTIFY_ON_JOIN ? 'ON' : 'OFF'}, Verify notifications: ${
        NOTIFY_ON_VERIFY ? 'ON' : 'OFF'
      }`
    );
    if (WA_OWNER_URL) {
      console.log(`💬 WhatsApp button → wa.me/${WA_OWNER_NUMBER}`);
    } else {
      console.warn('⚠️ OWNER_WHATSAPP is empty: WhatsApp button disabled');
    }

    app.listen(PORT, () => {
      console.log(`🚀 Server listening on port ${PORT}`);
    });
  } else {
    console.log('🤖 Starting bot in polling mode...');
    await bot.init().catch(() => {});
    await resolveChannel();
    await bot.api.setMyCommands([]).catch(() => {});
    await bot.api.deleteWebhook({ drop_pending_updates: true });
    await bot.start({
      drop_pending_updates: true,
      allowed_updates: ['message', 'callback_query', 'chat_member'],
    });
  }
}

main().catch((err) => {
  console.error('Fatal:', err);
  process.exit(1);
});
