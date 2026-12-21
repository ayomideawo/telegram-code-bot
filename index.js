import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import {
  Bot,
  InputFile,
  InlineKeyboard,
  webhookCallback,
  GrammyError,
  HttpError,
} from 'grammy';
import beautify from 'js-beautify';
import {
  extractFirstUrl,
  validateUrl,
  fetchPage,
  extractFromHtml,
  analyzePage,
  analyzeObfuscation,
  isMinified,
  extractAllUrls,
  combineCodeBlocks,
  formatBytes,
  filenameFromUrl,
  guessExtension,
  friendlyError,
} from './extractor.js';
import { generate3dGif } from './gif3d.js';
import {
  initAccessStore,
  getOrCreateUserCode,
  verifyCode,
  createSession,
  verifySession,
  getAccessStats,
} from './accessStore.js';
import { askGroq, askGroqQuick, isGroqEnabled, rebuildWebsiteWithGroq } from './groq.js';
import { deployToNetlify, isNetlifyEnabled } from './netlify.js';
import {
  initLimits,
  reserveWebsiteBuild,
  releaseWebsiteBuild,
  formatRetryAfter,
  getLimitsBackend,
} from './limits.js';

const beautifyJs = beautify.js;
const beautifyCss = beautify.css;
const beautifyHtml = beautify.html;

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/* ============================================================
   Config
   ============================================================ */

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const PORT = Number(process.env.PORT || 3000);
const WEBHOOK_URL =
  process.env.WEBHOOK_URL ||
  (process.env.RENDER_EXTERNAL_URL ? `${process.env.RENDER_EXTERNAL_URL}/webhook` : '');
const USE_WEBHOOK = Boolean(WEBHOOK_URL);
const PUBLIC_URL =
  process.env.RENDER_EXTERNAL_URL ||
  (WEBHOOK_URL ? new URL(WEBHOOK_URL).origin : `http://localhost:${PORT}`);

const MAX_BYTES = Number(process.env.MAX_HTML_MB || 5) * 1024 * 1024;
const TIMEOUT_MS = Number(process.env.FETCH_TIMEOUT_SEC || 30) * 1000;

const ALLOWED_USERS = process.env.ALLOWED_USERS
  ? new Set(process.env.ALLOWED_USERS.split(',').map((s) => Number(s.trim())).filter(Boolean))
  : null;

const CHANNEL_USERNAME = (process.env.CHANNEL_USERNAME || 'Xitexee').replace(/^@/, '');
const CHANNEL_URL = process.env.CHANNEL_URL || `https://t.me/${CHANNEL_USERNAME}`;
const CHANNEL_ID = process.env.CHANNEL_ID || `@${CHANNEL_USERNAME}`;
const REQUIRE_JOIN = String(process.env.REQUIRE_JOIN ?? 'true').toLowerCase() !== 'false';

const NOTIFY_ON_JOIN = String(process.env.NOTIFY_ON_JOIN ?? 'true').toLowerCase() !== 'false';
const NOTIFY_ON_VERIFY = String(process.env.NOTIFY_ON_VERIFY ?? 'false').toLowerCase() === 'true';

const ENV_BOT_USERNAME = (process.env.BOT_USERNAME || '').replace(/^@/, '');

const AUTO_BUILD_WEBSITE = String(process.env.AUTO_BUILD_WEBSITE ?? 'true').toLowerCase() !== 'false';
const DAILY_WEBSITE_LIMIT = Number(process.env.WEBSITE_DAILY_LIMIT ?? 1);
const WEBSITE_LIMIT_HOURS = Number(process.env.WEBSITE_LIMIT_HOURS || 24);

function normalizeWhatsAppNumber(raw) {
  let digits = String(raw || '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.startsWith('0')) digits = '234' + digits.slice(1);
  return digits;
}

const WA_OWNER_NUMBER = normalizeWhatsAppNumber(process.env.OWNER_WHATSAPP || '07076059940');
const WA_OWNER_MESSAGE =
  process.env.OWNER_WHATSAPP_MESSAGE || 'Hello Xitexe 👋 I need help with the FETCH bot.';
const WA_OWNER_URL = WA_OWNER_NUMBER
  ? `https://wa.me/${WA_OWNER_NUMBER}?text=${encodeURIComponent(WA_OWNER_MESSAGE)}`
  : null;

const BRAND_NAME = process.env.BOT_BRAND_NAME || 'FETCH v2.0';
const BRAND_OWNER = process.env.BOT_BRAND_OWNER || 'ayocodes';

if (!BOT_TOKEN) {
  console.error('❌ TELEGRAM_BOT_TOKEN is required in environment variables');
  process.exit(1);
}

initAccessStore();
initLimits();

const bot = new Bot(BOT_TOKEN);
let channelChatId = null;
let botUsername = ENV_BOT_USERNAME || null;

let ANIMATION_3D = null;
try {
  ANIMATION_3D = generate3dGif();
  console.log(`🧊 3D animation generated (${formatBytes(ANIMATION_3D.length)})`);
} catch (err) {
  console.warn('⚠️ Failed to generate 3D GIF:', err?.message || err);
}

/* ============================================================
   Extraction cache for rebuild buttons
   ============================================================ */

const extractionCache = new Map();
const MAX_CACHE_USERS = 300;

function saveExtractionContext(userId, ctxData) {
  extractionCache.set(String(userId), ctxData);
  if (extractionCache.size > MAX_CACHE_USERS) {
    const firstKey = extractionCache.keys().next().value;
    extractionCache.delete(firstKey);
  }
}

function getExtractionContext(userId) {
  return extractionCache.get(String(userId)) || null;
}

/* ============================================================
   Branding
   ============================================================ */

const FOOTER = `\n\n━━━━━━━━━━━━━━\n🛰️ <b>${BRAND_NAME}</b> · by ${BRAND_OWNER}\n📢 <a href="${CHANNEL_URL}">@${CHANNEL_USERNAME}</a>`;

const TEXTS = {
  start: `🛰️ <b>${BRAND_NAME}</b>
<i>3D scrape · Groq AI · Netlify auto-host</i>

Paste any website link and I'll return:
▫️ 📄 Beautified HTML
▫️ 📜 Deobfuscated JavaScript
▫️ 🎨 Cleaned CSS
▫️ 🧩 Code blocks
▫️ 🔬 Framework &amp; obfuscation analysis
▫️ 🌐 <b>Auto-host on Netlify (once per day)</b>
▫️ 🤖 Groq AI chat

<b>Commands:</b>
▫️ <code>/ai your question</code> — Ask Groq AI
▫️ <code>/rebuild url</code> — Extract + AI rebuild + Netlify deploy
▫️ Send a URL — extract + auto-host${FOOTER}`,

  needUrl: `🔗 <b>Send me a website link</b>\n\nExample: <code>https://example.com</code>\n\nOr ask AI: <code>/ai write a landing page</code>${FOOTER}`,

  gate: `🔒 <b>Channel required</b>\n\nTo use <b>${BRAND_NAME}</b> and unlock the website, please join our channel first:\n\n📢 <b>@${CHANNEL_USERNAME}</b>\n\nTap <b>Join Channel</b>, then <b>I've joined — Verify</b>.`,

  verified: `✅ <b>Verified!</b>\n\nYou can now paste any website link or ask Groq AI.${FOOTER}`,
};

/* ============================================================
   Keyboards
   ============================================================ */

function webAppOrUrlButton(kb, label, url) {
  if (!url) return kb;
  if (url.startsWith('https://') && typeof kb.webApp === 'function') {
    try {
      return kb.webApp(label, url);
    } catch {
      // fallback
    }
  }
  return kb.url(label, url);
}

function buildStartKeyboard() {
  const kb = new InlineKeyboard();
  kb.url(`📢 @${CHANNEL_USERNAME}`, CHANNEL_URL);
  if (WA_OWNER_URL) kb.url('💬 WhatsApp Owner', WA_OWNER_URL);
  kb.row().text('🔑 Get Website Code', 'get_web_code');
  if (PUBLIC_URL && PUBLIC_URL.startsWith('https://')) {
    webAppOrUrlButton(kb, '🧊 Open 3D Website', PUBLIC_URL);
  }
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

function buildVerifiedKeyboard() {
  const kb = new InlineKeyboard();
  if (PUBLIC_URL && PUBLIC_URL.startsWith('https://')) {
    webAppOrUrlButton(kb, '🧊 Open 3D Website', PUBLIC_URL);
    kb.row();
  }
  if (WA_OWNER_URL) kb.url('💬 WhatsApp Owner', WA_OWNER_URL);
  kb.url(`📢 @${CHANNEL_USERNAME}`, CHANNEL_URL);
  return kb;
}

function buildContactKeyboard() {
  const kb = new InlineKeyboard();
  if (WA_OWNER_URL) kb.url('💬 WhatsApp Owner', WA_OWNER_URL);
  kb.url(`📢 @${CHANNEL_USERNAME}`, CHANNEL_URL);
  kb.row().text('🔑 Get Website Code', 'get_web_code');
  return kb;
}

function buildPostExtractKeyboard() {
  const kb = new InlineKeyboard();
  if (isNetlifyEnabled() || isGroqEnabled()) {
    kb.text('🌐 Create Website → Netlify', 'rebuild_netlify');
    kb.text('🤖 Groq Summary', 'groq_summary');
    kb.row();
  }
  if (WA_OWNER_URL) kb.url('💬 WhatsApp Owner', WA_OWNER_URL);
  kb.url(`📢 @${CHANNEL_USERNAME}`, CHANNEL_URL);
  return kb;
}

function buildUseBotKeyboard() {
  const kb = new InlineKeyboard();
  if (botUsername) {
    kb.url('🔑 Get Private Code', `https://t.me/${botUsername}?start=getcode`);
    kb.url('🚀 Use Bot', `https://t.me/${botUsername}`);
  } else {
    kb.url(`📢 @${CHANNEL_USERNAME}`, CHANNEL_URL);
  }
  return kb;
}

/* ============================================================
   Helpers
   ============================================================ */

function escapeHtml(s) {
  return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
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
  if (cached && Date.now() - cached.ts < JOIN_CACHE_TTL) return { ok: cached.ok };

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

async function safeSend(chatId, text, opts = {}) {
  try {
    return await bot.api.sendMessage(chatId, text, opts);
  } catch (err) {
    console.warn('⚠️ safeSend failed:', err?.description || err?.message || err);
    return null;
  }
}

async function safeEdit(chatId, messageId, text, opts = {}) {
  try {
    return await bot.api.editMessageText(chatId, messageId, text, opts);
  } catch {
    return null;
  }
}

/* ============================================================
   Safe beautify wrappers
   ============================================================ */

function safeBeautifyJs(code) {
  try {
    return beautifyJs(code, { indent_size: 2, indent_char: ' ' });
  } catch {
    return code;
  }
}

function safeBeautifyCss(code) {
  try {
    return beautifyCss(code, { indent_size: 2, indent_char: ' ' });
  } catch {
    return code;
  }
}

function safeBeautifyHtml(html) {
  try {
    return beautifyHtml(html, {
      indent_size: 2,
      indent_char: ' ',
      max_preserve_newlines: 2,
    });
  } catch {
    return html;
  }
}

/* ============================================================
   Website build job (background, auto-hosts on Netlify)
   ============================================================ */

async function executeWebsiteBuildJob({
  chatId,
  userId,
  context,
  statusMessageId,
  releaseOnFailure,
  source,
}) {
  try {
    const rebuilt = await rebuildWebsiteWithGroq({
      finalUrl: context.finalUrl,
      title: context.title,
      html: context.rawHtml,
      inlineStyles: context.inlineStyles,
      inlineScripts: context.inlineScripts,
      linkedStyles: context.linkedStyles,
      linkedScripts: context.linkedScripts,
    });

    if (statusMessageId) {
      await safeEdit(
        chatId,
        statusMessageId,
        `🧠 <b>Rebuild done</b>\n${escapeHtml(rebuilt.aiNote || '')}\n\n🚀 <b>Uploading to Netlify…</b>`,
        { parse_mode: 'HTML', disable_web_page_preview: true }
      );
    }

    const files = [{ name: 'index.html', data: rebuilt.indexHtml }];
    if (rebuilt.stylesCss?.trim()) {
      files.push({ name: 'styles.css', data: rebuilt.stylesCss });
    }
    if (rebuilt.appJs?.trim()) {
      files.push({ name: 'app.js', data: rebuilt.appJs });
    }

    const deployed = await deployToNetlify({
      files,
      finalUrl: context.finalUrl,
    });

    await safeSend(
      chatId,
      `🌐 <b>Website Live!</b>\n\n` +
        `🔗 <a href="${deployed.url}">${deployed.url}</a>\n\n` +
        `🛠️ <a href="${deployed.adminUrl}">Netlify Admin</a>\n` +
        `🧠 ${escapeHtml(rebuilt.aiNote || '')}\n` +
        `📦 Files: ${files.map((f) => f.name).join(', ')}\n` +
        `🌍 Public: <b>Yes</b>${FOOTER}`,
      { parse_mode: 'HTML', disable_web_page_preview: false }
    );

    try {
      await bot.api.sendDocument(
        chatId,
        new InputFile(deployed.zipBuffer, `${deployed.siteName || 'website'}.zip`),
        {
          caption: '📦 Downloadable ZIP of the rebuilt website (also deployed to Netlify)',
        }
      );
    } catch (err) {
      console.warn('⚠️ Could not send ZIP:', err?.message || err);
    }
  } catch (err) {
    console.error(`Website build job failed (${source}):`, err);

    if (releaseOnFailure) {
      await releaseWebsiteBuild(userId).catch(() => {});
    }

    const text =
      `❌ <b>Website build failed</b>\n\n` +
      `${escapeHtml(err?.message || 'Unknown error')}\n\n` +
      `${releaseOnFailure ? '✅ Your daily website limit was not used.' : ''}`;

    if (statusMessageId) {
      await safeEdit(chatId, statusMessageId, text, {
        parse_mode: 'HTML',
        disable_web_page_preview: true,
      });
    } else {
      await safeSend(chatId, text, {
        parse_mode: 'HTML',
        disable_web_page_preview: true,
      });
    }
  }
}

async function startWebsiteBuild({
  ctx,
  userId,
  context,
  source = 'manual',
  initialStatus = '🧠 <b>Groq AI is rebuilding the website…</b>',
}) {
  if (!isNetlifyEnabled() || !isGroqEnabled()) {
    const missing = [];
    if (!isGroqEnabled()) missing.push('GROQ_API_KEY');
    if (!isNetlifyEnabled()) missing.push('NETLIFY_AUTH_TOKEN');

    await ctx.reply(
      `❌ Missing configuration: <code>${missing.join(', ')}</code>`,
      { parse_mode: 'HTML', reply_markup: buildContactKeyboard() }
    );
    return null;
  }

  const reservation = await reserveWebsiteBuild(userId);

  if (!reservation.ok) {
    const wait = formatRetryAfter(reservation.retryAfterSeconds);
    await ctx.reply(
      `⏳ <b>Daily AI website limit reached</b>\n\n` +
        `You can create <b>${reservation.limit || 1}</b> AI website per day.\n` +
        `Next build available in <b>${wait}</b>.\n\n` +
        `Code extraction still works normally.`,
      { parse_mode: 'HTML', reply_markup: buildContactKeyboard() }
    );
    return null;
  }

  const status = await ctx.reply(initialStatus, { parse_mode: 'HTML' });

  const releaseOnFailure = Boolean(
    reservation.ok && !reservation.bypass && !reservation.unlimited
  );

  void executeWebsiteBuildJob({
    chatId: ctx.chat.id,
    userId,
    context,
    statusMessageId: status.message_id,
    releaseOnFailure,
    source,
  });

  return reservation;
}

/* ============================================================
   Private website code delivery
   ============================================================ */

async function sendPrivateWebsiteCode(ctx) {
  const user = ctx.from;
  const { code } = getOrCreateUserCode(user);

  const lines = [
    `🔑 <b>Your Private Website Code</b>`,
    '',
    `<code>${code}</code>`,
    '',
    `Use this code on the website to unlock the 3D Scanner:`,
    `<a href="${PUBLIC_URL}">${escapeHtml(PUBLIC_URL)}</a>`,
    '',
    `▫️ Private to your Telegram account`,
    `▫️ Do not share publicly`,
    `▫️ Requires staying in @${CHANNEL_USERNAME}`,
    FOOTER,
  ];

  const kb = new InlineKeyboard();
  if (PUBLIC_URL && PUBLIC_URL.startsWith('https://')) {
    webAppOrUrlButton(kb, '🧊 Open Website & Unlock', PUBLIC_URL);
    kb.row();
  }
  kb.url(`📢 @${CHANNEL_USERNAME}`, CHANNEL_URL);

  await ctx.reply(lines.join('\n'), {
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    reply_markup: kb,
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
    // ignore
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
    `\n\n🔑 <b>Need your private website code?</b>\n` +
    `Tap <b>Get Private Code</b> below to open the bot and receive it privately.` +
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
   Channel join listener
   ============================================================ */

bot.on('chat_member', async (ctx) => {
  const cm = ctx.update.chat_member;
  if (!cm) return;
  if (!isTargetChannel(cm.chat)) return;

  const oldStatus = cm.old_chat_member?.status;
  const newStatus = cm.new_chat_member?.status;
  const user = cm.new_chat_member?.user;
  if (!user || user.is_bot) return;

  const joined =
    newStatus === 'member' && (oldStatus === 'left' || oldStatus === 'kicked');
  if (!joined) return;

  joinCache.delete(user.id);

  await postJoinNotification(ctx.api, user);

  try {
    const { code } = getOrCreateUserCode(user);
    const dmText =
      `🎉 <b>Welcome to @${CHANNEL_USERNAME}!</b>\n\n` +
      `🔑 <b>Your Private Website Code</b>\n<code>${code}</code>\n\n` +
      `Use this code on the website to unlock the 3D Scanner:\n` +
      `<a href="${PUBLIC_URL}">${escapeHtml(PUBLIC_URL)}</a>\n\n` +
      `_Private to your account · do not share._` +
      FOOTER;

    const kb = new InlineKeyboard();
    if (PUBLIC_URL.startsWith('https://')) {
      webAppOrUrlButton(kb, '🧊 Open Website & Unlock', PUBLIC_URL);
    }

    await ctx.api.sendMessage(user.id, dmText, {
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      reply_markup: kb,
    });
  } catch {
    // Telegram forbids bots from DMing users who never started the bot.
  }
});

/* ============================================================
   Callback buttons
   ============================================================ */

bot.callbackQuery('verify_join', async (ctx) => {
  const userId = ctx.from?.id;
  if (userId) joinCache.delete(userId);

  const { ok } = await checkMembership(ctx);
  if (ok) {
    await ctx.answerCallbackQuery({
      text: '✅ Verified! Sending your private code…',
      show_alert: false,
    });

    await ctx
      .editMessageText(TEXTS.verified, {
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        reply_markup: buildVerifiedKeyboard(),
      })
      .catch(() => {});

    await sendPrivateWebsiteCode(ctx);
    if (userId) await postVerifyNotification(ctx.api, ctx.from);
  } else {
    await ctx.answerCallbackQuery({
      text: `❌ You haven't joined @${CHANNEL_USERNAME} yet. Please join first.`,
      show_alert: true,
    });
  }
});

bot.callbackQuery('get_web_code', async (ctx) => {
  await ctx.answerCallbackQuery({ text: '🔑 Sending your private code…' });

  const { ok } = await checkMembership(ctx);
  if (!ok) {
    await sendJoinGate(ctx);
    return;
  }

  await sendPrivateWebsiteCode(ctx);
});

bot.callbackQuery('groq_summary', async (ctx) => {
  await ctx.answerCallbackQuery({ text: '🤖 Asking Groq AI…' });

  if (!isGroqEnabled()) {
    await ctx.reply('❌ GROQ_API_KEY is not configured on the server.');
    return;
  }

  const userId = ctx.from?.id;
  const cached = getExtractionContext(userId);

  if (!cached) {
    await ctx.reply('Send a website link first, then tap Groq Summary.');
    return;
  }

  const status = await ctx.reply('🤖 <b>Groq is analyzing the page…</b>', {
    parse_mode: 'HTML',
  });

  try {
    const answer = await askGroqQuick(
      `Analyze this website briefly for the user.\n` +
        `URL: ${cached.finalUrl}\n` +
        `Title: ${cached.title || 'unknown'}\n` +
        `Frameworks: ${(cached.frameworks || []).join(', ') || 'none'}\n` +
        `Inline scripts: ${cached.inlineScripts.length}, styles: ${cached.inlineStyles.length}, linked JS: ${cached.linkedScripts.length}, linked CSS: ${cached.linkedStyles.length}\n` +
        `What does this site do, how is it built, and how could the user reuse its code? Keep it under 150 words.`
    );

    await editOrReply(
      ctx,
      status,
      `🤖 <b>Groq AI Summary</b>\n\n${escapeHtml(answer)}${FOOTER}`
    );
  } catch (err) {
    await editOrReply(
      ctx,
      status,
      `❌ Groq failed: ${escapeHtml(err?.message || 'Unknown error')}`
    );
  }
});

bot.callbackQuery('rebuild_netlify', async (ctx) => {
  const userId = ctx.from?.id;
  const cached = getExtractionContext(userId);

  if (!cached) {
    await ctx.answerCallbackQuery({ text: 'Send a link first', show_alert: true });
    return;
  }

  await ctx.answerCallbackQuery({ text: '🚀 Starting website build…' });

  await startWebsiteBuild({
    ctx,
    userId,
    context: cached,
    source: 'button',
    initialStatus: '🧠 <b>Groq AI is rebuilding the website…</b>',
  });
});

/* ============================================================
   Commands
   ============================================================ */

bot.command('start', async (ctx) => {
  const payload = String(ctx.match || '').trim().toLowerCase();

  if (payload === 'getcode') {
    const { ok } = await checkMembership(ctx);
    if (!ok) {
      await sendJoinGate(ctx);
      return;
    }
    await sendPrivateWebsiteCode(ctx);
    return;
  }

  if (ANIMATION_3D) {
    try {
      await ctx.replyWithAnimation(new InputFile(ANIMATION_3D, 'fetch-3d.gif'), {
        caption: TEXTS.start,
        parse_mode: 'HTML',
        reply_markup: buildStartKeyboard(),
      });
      return;
    } catch (err) {
      console.warn(
        '⚠️ 3D animation send failed, falling back to text:',
        err?.message || err
      );
    }
  }

  await ctx.reply(TEXTS.start, {
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    reply_markup: buildStartKeyboard(),
  });
});

bot.command('code', async (ctx) => {
  const { ok } = await checkMembership(ctx);
  if (!ok) {
    await sendJoinGate(ctx);
    return;
  }
  await sendPrivateWebsiteCode(ctx);
});

bot.command('ai', async (ctx) => {
  const question = String(ctx.match || '').trim();
  if (!question) {
    await ctx.reply(
      '🤖 Usage: <code>/ai your question</code>\nExample: <code>/ai write a modern landing page for a shoe store</code>',
      { parse_mode: 'HTML' }
    );
    return;
  }
  await handleAiQuestion(ctx, question);
});

bot.command('rebuild', async (ctx) => {
  const raw = String(ctx.match || '').trim();
  const url = extractFirstUrl(raw);

  if (!url) {
    await ctx.reply('Usage: <code>/rebuild https://example.com</code>', {
      parse_mode: 'HTML',
    });
    return;
  }

  const userId = ctx.from?.id || ctx.chat.id;
  const status = await ctx.reply('🛰️ <b>Fetching page…</b>', {
    parse_mode: 'HTML',
  });

  try {
    const validation = validateUrl(url);
    if (!validation.ok) {
      await editOrReply(ctx, status, `❌ ${escapeHtml(validation.reason)}`);
      return;
    }

    const page = await fetchPage(url, {
      timeoutMs: TIMEOUT_MS,
      maxBytes: MAX_BYTES,
    });

    if (!page.ok) {
      await editOrReply(ctx, status, `❌ Site returned HTTP ${page.status}`);
      return;
    }

    const extracted = extractFromHtml(page.text, page.finalUrl);
    const info = analyzePage(page.text);

    const context = {
      finalUrl: page.finalUrl,
      title: info.title,
      frameworks: info.frameworks,
      rawHtml: page.text,
      inlineStyles: extracted.inlineStyles,
      inlineScripts: extracted.inlineScripts,
      linkedStyles: extracted.linkedStyles,
      linkedScripts: extracted.linkedScripts,
    };

    saveExtractionContext(userId, context);

    await editOrReply(
      ctx,
      status,
      `✅ Extracted <code>${escapeHtml(page.finalUrl)}</code>\nStarting AI rebuild…`
    );

    await startWebsiteBuild({
      ctx,
      userId,
      context,
      source: 'command',
      initialStatus: '🧠 <b>Groq AI is rebuilding the website…</b>',
    });
  } catch (err) {
    console.error('/rebuild error:', err);
    await editOrReply(
      ctx,
      status,
      `❌ <b>Rebuild failed</b>\n\n${escapeHtml(err?.message || 'Unknown error')}`
    );
  }
});

/* ============================================================
   AI question handler
   ============================================================ */

async function handleAiQuestion(ctx, question) {
  if (!isGroqEnabled()) {
    await ctx.reply('❌ GROQ_API_KEY is not configured on the server.');
    return;
  }

  const status = await ctx.reply('🤖 <b>Groq is thinking…</b>', {
    parse_mode: 'HTML',
  });

  try {
    const answer = await askGroqQuick(question);
    const body = `🤖 <b>Groq AI</b>\n\n${escapeHtml(answer)}${FOOTER}`;
    const chunks = [];

    for (let i = 0; i < body.length; i += 3800) {
      chunks.push(body.slice(i, i + 3800));
    }

    await editOrReply(ctx, status, chunks[0] || '🤖 Done.');
    for (let i = 1; i < chunks.length; i++) {
      await ctx.reply(chunks[i], {
        parse_mode: 'HTML',
        disable_web_page_preview: true,
      });
    }
  } catch (err) {
    await editOrReply(
      ctx,
      status,
      `❌ Groq error: ${escapeHtml(err?.message || 'Unknown')}`
    );
  }
}

/* ============================================================
   Message handler
   ============================================================ */

bot.on('message:text', async (ctx) => {
  const text = ctx.message.text.trim();
  if (text.startsWith('/')) return;

  if (/^ai\s+/i.test(text) && !/https?:\/\//i.test(text)) {
    const question = text.replace(/^ai\s+/i, '').trim();
    if (question) {
      await handleAiQuestion(ctx, question);
      return;
    }
  }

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
   FETCH pipeline
   ============================================================ */

async function handleUrl(ctx, urlStr) {
  const userId = ctx.from?.id || ctx.chat.id;

  const wait = getRateLimitRemaining(userId);
  if (wait > 0) {
    await ctx.reply(`⏳ Slow down a bit — try again in ${Math.ceil(wait / 1000)}s.`, {
      reply_markup: buildContactKeyboard(),
    });
    return;
  }

  const statusMsg = await ctx.reply('🛰️ <b>Connecting…</b>', {
    parse_mode: 'HTML',
  });

  try {
    const validation = validateUrl(urlStr);
    if (!validation.ok) {
      await editOrReply(ctx, statusMsg, `❌ <b>${validation.reason}</b>`, {
        reply_markup: buildContactKeyboard(),
      });
      return;
    }

    await editOrReply(ctx, statusMsg, '📡 <b>Fetching page…</b>');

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
        `📄 <b>Non-HTML content</b>\n\n▫️ Type: <code>${escapeHtml(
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

    await editOrReply(ctx, statusMsg, '🔧 <b>Analyzing &amp; beautifying…</b>');

    const rawExtracted = extractFromHtml(page.text, page.finalUrl);
    const info = analyzePage(page.text);
    const allUrls = extractAllUrls(page.text, page.finalUrl);

    const contextForBuild = {
      finalUrl: page.finalUrl,
      title: info.title,
      frameworks: info.frameworks,
      rawHtml: page.text,
      inlineStyles: rawExtracted.inlineStyles,
      inlineScripts: rawExtracted.inlineScripts,
      linkedStyles: rawExtracted.linkedStyles,
      linkedScripts: rawExtracted.linkedScripts,
    };

    saveExtractionContext(userId, contextForBuild);

    const joinedJs = rawExtracted.inlineScripts.join('\n\n');
    const obf = analyzeObfuscation(joinedJs);
    const minifiedCount = rawExtracted.inlineScripts.filter(isMinified).length;

    const beautifiedHtml = safeBeautifyHtml(page.text);
    const beautifiedScripts = rawExtracted.inlineScripts.map(safeBeautifyJs);
    const beautifiedStyles = rawExtracted.inlineStyles.map(safeBeautifyCss);

    const rawLines = page.text.split('\n').length;

    const limitLabel =
      DAILY_WEBSITE_LIMIT <= 0 ? 'unlimited' : `${DAILY_WEBSITE_LIMIT} per ${WEBSITE_LIMIT_HOURS}h`;

    const reportLines = [];
    reportLines.push(`🛰️ <b>${BRAND_NAME} · Report</b>`);
    reportLines.push('');
    reportLines.push(`🌐 <b>Target</b>`);
    reportLines.push(`<code>${escapeHtml(page.finalUrl)}</code>`);
    reportLines.push('');

    reportLines.push(`📋 <b>Page info</b>`);
    reportLines.push(
      `▫️ Title: ${info.title ? escapeHtml(info.title.slice(0, 80)) : '<i>not set</i>'}`
    );
    if (info.description) {
      reportLines.push(
        `▫️ Description: ${escapeHtml(info.description.slice(0, 120))}`
      );
    }
    if (info.language) {
      reportLines.push(`▫️ Language: <code>${escapeHtml(info.language)}</code>`);
    }
    if (info.generator) {
      reportLines.push(
        `▫️ Generator: <code>${escapeHtml(info.generator.slice(0, 60))}</code>`
      );
    }
    reportLines.push(
      `▫️ Framework: ${
        info.frameworks.length
          ? info.frameworks.map((f) => `<b>${escapeHtml(f)}</b>`).join(' · ')
          : '<i>not detected</i>'
      }`
    );
    reportLines.push(`▫️ HTTP: <code>${page.status}</code>`);
    reportLines.push('');

    reportLines.push(`📦 <b>Extraction</b>`);
    reportLines.push(
      `▫️ HTML: <code>${formatBytes(page.sizeBytes)}</code> · <code>${rawLines.toLocaleString()}</code> lines`
    );
    reportLines.push(
      `▫️ Inline scripts: <code>${rawExtracted.inlineScripts.length}</code>${
        minifiedCount ? ` (<code>${minifiedCount}</code> minified)` : ''
      }`
    );
    reportLines.push(
      `▫️ Inline styles: <code>${rawExtracted.inlineStyles.length}</code>`
    );
    reportLines.push(
      `▫️ Code blocks: <code>${rawExtracted.codeBlocks.length}</code>`
    );
    reportLines.push(
      `▫️ Linked JS: <code>${rawExtracted.linkedScripts.length}</code>`
    );
    reportLines.push(
      `▫️ Linked CSS: <code>${rawExtracted.linkedStyles.length}</code>`
    );
    reportLines.push(`▫️ URLs found: <code>${allUrls.length}</code>`);
    reportLines.push('');

    reportLines.push(`🔬 <b>Deobfuscation</b>`);
    reportLines.push(`▫️ Base64 strings: <code>${obf.base64Count}</code>`);
    reportLines.push(`▫️ Hex escapes: <code>${obf.hexCount}</code>`);
    reportLines.push(`▫️ Unicode escapes: <code>${obf.unicodeCount}</code>`);
    reportLines.push(`▫️ <code>eval()</code> calls: <code>${obf.evalCount}</code>`);
    reportLines.push(
      `▫️ <code>debugger</code> stmts: <code>${obf.debuggerCount}</code>`
    );
    reportLines.push(
      `▫️ <code>_0x</code> obfuscator: ${
        obf.hasObfuscatorIo ? '⚠️ <b>detected</b>' : '<i>none</i>'
      }`
    );
    reportLines.push(
      `▫️ Verdict: ${
        obf.suspicious ? '⚠️ <b>obfuscated</b>' : '✅ <b>clean</b>'
      }`
    );
    reportLines.push('');

    reportLines.push(`📎 <b>Files attached below</b>`);
    reportLines.push(
      `▫️ <code>${filenameFromUrl(page.finalUrl, 'html', 'beautified')}</code>`
    );
    if (beautifiedScripts.length) {
      reportLines.push(
        `▫️ <code>${filenameFromUrl(page.finalUrl, 'js', 'scripts')}</code>`
      );
    }
    if (beautifiedStyles.length) {
      reportLines.push(
        `▫️ <code>${filenameFromUrl(page.finalUrl, 'css', 'styles')}</code>`
      );
    }
    if (rawExtracted.codeBlocks.length) {
      reportLines.push(
        `▫️ <code>${filenameFromUrl(page.finalUrl, 'txt', 'code-blocks')}</code>`
      );
    }
    reportLines.push(
      `▫️ <code>${filenameFromUrl(page.finalUrl, 'txt', 'urls')}</code>`
    );

    if (AUTO_BUILD_WEBSITE && isNetlifyEnabled() && isGroqEnabled()) {
      reportLines.push('');
      reportLines.push(
        `🌐 <b>Auto-hosting on Netlify:</b> enabled (${limitLabel})\nBuilding your live site automatically below…`
      );
    } else if (isNetlifyEnabled() || isGroqEnabled()) {
      reportLines.push('');
      reportLines.push(
        `🌐 <b>Want the exact website live?</b>\nTap <b>Create Website → Netlify</b> below. (${limitLabel})`
      );
    }

    reportLines.push(FOOTER);

    let report = reportLines.join('\n');
    if (report.length > 3900) {
      report = report.slice(0, 3850) + '\n…' + FOOTER;
    }

    await editOrReply(ctx, statusMsg, report, {
      reply_markup: buildPostExtractKeyboard(),
    });

    await sendFile(
      ctx,
      Buffer.from(beautifiedHtml, 'utf8'),
      filenameFromUrl(page.finalUrl, 'html', 'beautified'),
      `📄 Beautified HTML — ${formatBytes(Buffer.byteLength(beautifiedHtml))}`
    );

    if (beautifiedScripts.length) {
      const combined = beautifiedScripts
        .map(
          (s, i) => `/* ============= Script #${i + 1} ============= */\n\n${s}`
        )
        .join('\n\n');
      await sendFile(
        ctx,
        Buffer.from(combined, 'utf8'),
        filenameFromUrl(page.finalUrl, 'js', 'scripts'),
        `📜 ${beautifiedScripts.length} script(s) — beautified${
          minifiedCount ? ` · ${minifiedCount} deobfuscated` : ''
        }`
      );
    }

    if (beautifiedStyles.length) {
      const combined = beautifiedStyles
        .map(
          (s, i) => `/* ============= Style #${i + 1} ============= */\n\n${s}`
        )
        .join('\n\n');
      await sendFile(
        ctx,
        Buffer.from(combined, 'utf8'),
        filenameFromUrl(page.finalUrl, 'css', 'styles'),
        `🎨 ${beautifiedStyles.length} style(s)`
      );
    }

    if (rawExtracted.codeBlocks.length) {
      const combined = combineCodeBlocks(rawExtracted.codeBlocks);
      if (combined.length <= 3800) {
        try {
          await ctx.reply(
            `<b>🧩 Code blocks (${rawExtracted.codeBlocks.length})</b>\n\n<pre>${escapeHtml(
              combined
            )}</pre>`,
            { parse_mode: 'HTML', reply_markup: buildContactKeyboard() }
          );
        } catch {
          await ctx.reply(combined, { reply_markup: buildContactKeyboard() });
        }
      } else {
        await sendFile(
          ctx,
          Buffer.from(combined, 'utf8'),
          filenameFromUrl(page.finalUrl, 'txt', 'code-blocks'),
          `🧩 ${rawExtracted.codeBlocks.length} code block(s)`
        );
      }
    }

    if (allUrls.length) {
      const urlList = allUrls.slice(0, 500).join('\n');
      await sendFile(
        ctx,
        Buffer.from(urlList, 'utf8'),
        filenameFromUrl(page.finalUrl, 'txt', 'urls'),
        `🔗 ${allUrls.length} URL(s) found${
          allUrls.length > 500 ? ' (first 500)' : ''
        }`
      );
    }

    if (AUTO_BUILD_WEBSITE && isNetlifyEnabled() && isGroqEnabled()) {
      await startWebsiteBuild({
        ctx,
        userId,
        context: contextForBuild,
        source: 'auto',
        initialStatus: '🧠 <b>Auto-building this website with Groq AI…</b>',
      });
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
   Error handler & boot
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

async function resolveChannel() {
  botUsername = bot.botInfo?.username || ENV_BOT_USERNAME || null;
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
  console.log(`🤖 Bot username resolved: ${botUsername || 'UNKNOWN'}`);
}

/* ============================================================
   Express server: website gate + extraction API
   ============================================================ */

function createWebApp() {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '1mb' }));

  const html3dPath = path.join(__dirname, '3d.html');

  app.get('/', (_req, res) => {
    if (fs.existsSync(html3dPath)) {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.sendFile(html3dPath);
    }
    return res.type('text').send(`${BRAND_NAME} Telegram bot is running ✅`);
  });

  app.get('/3d', (_req, res) => {
    if (fs.existsSync(html3dPath)) return res.sendFile(html3dPath);
    return res.redirect('/');
  });

  app.get('/3d.gif', (_req, res) => {
    if (!ANIMATION_3D) return res.status(404).end();
    res.setHeader('Content-Type', 'image/gif');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    return res.send(ANIMATION_3D);
  });

  app.get('/api/config', (_req, res) => {
    res.json({
      ok: true,
      botUsername: botUsername || ENV_BOT_USERNAME || null,
      channelUsername: CHANNEL_USERNAME,
      channelUrl: CHANNEL_URL,
      publicUrl: PUBLIC_URL,
      requireJoin: REQUIRE_JOIN,
      brandName: BRAND_NAME,
      brandOwner: BRAND_OWNER,
      aiEnabled: isGroqEnabled(),
      netlifyEnabled: isNetlifyEnabled(),
      autoBuildWebsite: AUTO_BUILD_WEBSITE,
      websiteDailyLimit: DAILY_WEBSITE_LIMIT,
      websiteLimitHours: WEBSITE_LIMIT_HOURS,
      limitsBackend: getLimitsBackend(),
    });
  });

  app.get('/health', (_req, res) =>
    res.json({
      ok: true,
      brand: BRAND_NAME,
      animation3d: Boolean(ANIMATION_3D),
      channel: CHANNEL_USERNAME,
      botUsername,
      websiteGate: REQUIRE_JOIN,
      groqEnabled: isGroqEnabled(),
      netlifyEnabled: isNetlifyEnabled(),
      autoBuildWebsite: AUTO_BUILD_WEBSITE,
      websiteDailyLimit: DAILY_WEBSITE_LIMIT,
      websiteLimitHours: WEBSITE_LIMIT_HOURS,
      limitsBackend: getLimitsBackend(),
      access: getAccessStats(),
      timestamp: new Date().toISOString(),
    })
  );

  /* ----- Step 1: Verify private code ----- */
  const verifyLimits = new Map();

  app.post('/api/verify-code', (req, res) => {
    const ip =
      req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown';
    const now = Date.now();
    const last = verifyLimits.get(ip) || 0;

    if (now - last < 1500) {
      return res
        .status(429)
        .json({ ok: false, error: 'Too fast — wait a moment.' });
    }

    verifyLimits.set(ip, now);
    if (verifyLimits.size > 3000) verifyLimits.clear();

    const code = String(req.body?.code || '').trim();
    const result = verifyCode(code);

    if (!result.ok) {
      return res.status(401).json({
        ok: false,
        error:
          'Invalid code. Join the channel and get your private code from the bot.',
      });
    }

    const session = createSession({
      userId: result.userId,
      code: result.code,
    });

    return res.json({
      ok: true,
      token: session.token,
      expiresAt: session.expiresAt,
      userId: result.userId,
      isMaster: Boolean(result.isMaster),
    });
  });

  /* ----- Session status ----- */
  app.get('/api/access-status', (req, res) => {
    const token = req.headers['x-access-token'] || req.query.token || '';
    const result = verifySession(token);

    if (!result.ok) {
      return res.status(401).json({ ok: false, error: result.reason });
    }

    return res.json({
      ok: true,
      expiresAt: new Date(result.session.expiresAt).toISOString(),
    });
  });

  /* ----- Protected extraction API ----- */
  app.post('/api/extract', async (req, res) => {
    try {
      const token = req.headers['x-access-token'] || req.body?.token || '';
      const auth = verifySession(token);

      if (!auth.ok) {
        return res.status(401).json({
          ok: false,
          error:
            'Website locked. Join @' +
            CHANNEL_USERNAME +
            ' and get your private code from the bot.',
        });
      }

      const rawUrl = String(req.body?.url || '').trim();
      const validation = validateUrl(rawUrl);

      if (!validation.ok) {
        return res.status(400).json({ ok: false, error: validation.reason });
      }

      const page = await fetchPage(rawUrl, {
        timeoutMs: TIMEOUT_MS,
        maxBytes: MAX_BYTES,
      });

      if (!page.ok) {
        return res.status(502).json({
          ok: false,
          error: `Site returned HTTP ${page.status} ${page.statusText}`,
        });
      }

      const ctLower = page.contentType.toLowerCase();
      const isHtml =
        ctLower.includes('html') ||
        ctLower.includes('xml') ||
        /^\s*<(!doctype|html)/i.test(page.text);

      if (!isHtml) {
        return res.json({
          ok: true,
          finalUrl: page.finalUrl,
          status: page.status,
          size: formatBytes(page.sizeBytes),
          info: { title: 'Non-HTML content', frameworks: [] },
          counts: {
            inlineScripts: 0,
            minified: 0,
            inlineStyles: 0,
            codeBlocks: 0,
            linkedScripts: 0,
            linkedStyles: 0,
          },
          obf: { suspicious: false },
          files: { rawText: page.text },
        });
      }

      const extracted = extractFromHtml(page.text, page.finalUrl);
      const info = analyzePage(page.text);
      const allUrls = extractAllUrls(page.text, page.finalUrl);
      const joinedJs = extracted.inlineScripts.join('\n\n');
      const obf = analyzeObfuscation(joinedJs);
      const minifiedCount = extracted.inlineScripts.filter(isMinified).length;

      const beautifiedHtml = safeBeautifyHtml(page.text);
      const beautifiedScripts = extracted.inlineScripts
        .map(
          (s, i) => `/* ===== Script #${i + 1} ===== */\n\n${safeBeautifyJs(s)}`
        )
        .join('\n\n');
      const beautifiedStyles = extracted.inlineStyles
        .map(
          (s, i) => `/* ===== Style #${i + 1} ===== */\n\n${safeBeautifyCss(s)}`
        )
        .join('\n\n');

      return res.json({
        ok: true,
        finalUrl: page.finalUrl,
        status: page.status,
        size: formatBytes(page.sizeBytes),
        info,
        counts: {
          inlineScripts: extracted.inlineScripts.length,
          minified: minifiedCount,
          inlineStyles: extracted.inlineStyles.length,
          codeBlocks: extracted.codeBlocks.length,
          linkedScripts: extracted.linkedScripts.length,
          linkedStyles: extracted.linkedStyles.length,
        },
        obf,
        files: {
          beautifiedHtml,
          beautifiedScripts,
          beautifiedStyles,
          codeBlocks: extracted.codeBlocks.length
            ? combineCodeBlocks(extracted.codeBlocks)
            : '',
          urls: allUrls.slice(0, 1000).join('\n'),
        },
      });
    } catch (err) {
      return res.status(500).json({ ok: false, error: friendlyError(err) });
    }
  });

  /* ----- Protected AI + Netlify rebuild API ----- */
  app.post('/api/rebuild', async (req, res) => {
    let reservation = null;
    let userId = null;

    try {
      const token = req.headers['x-access-token'] || req.body?.token || '';
      const auth = verifySession(token);

      if (!auth.ok) {
        return res.status(401).json({
          ok: false,
          error: 'Website locked. Unlock with your private code first.',
        });
      }

      userId = auth.session.userId;

      if (!isNetlifyEnabled() || !isGroqEnabled()) {
        return res.status(400).json({
          ok: false,
          error: 'GROQ_API_KEY or NETLIFY_AUTH_TOKEN is not configured on server.',
        });
      }

      const rawUrl = String(req.body?.url || '').trim();
      const validation = validateUrl(rawUrl);
      if (!validation.ok) {
        return res.status(400).json({ ok: false, error: validation.reason });
      }

      const page = await fetchPage(rawUrl, {
        timeoutMs: TIMEOUT_MS,
        maxBytes: MAX_BYTES,
      });

      if (!page.ok) {
        return res.status(502).json({
          ok: false,
          error: `Site returned HTTP ${page.status} ${page.statusText}`,
        });
      }

      const extracted = extractFromHtml(page.text, page.finalUrl);
      const info = analyzePage(page.text);

      reservation = await reserveWebsiteBuild(userId);

      if (!reservation.ok) {
        return res.status(429).json({
          ok: false,
          error: `Daily AI website limit reached. Try again in ${formatRetryAfter(
            reservation.retryAfterSeconds
          )}.`,
          retryAfterSeconds: reservation.retryAfterSeconds,
          limit: reservation.limit,
        });
      }

      const rebuilt = await rebuildWebsiteWithGroq({
        finalUrl: page.finalUrl,
        title: info.title,
        html: page.text,
        inlineStyles: extracted.inlineStyles,
        inlineScripts: extracted.inlineScripts,
        linkedStyles: extracted.linkedStyles,
        linkedScripts: extracted.linkedScripts,
      });

      const files = [{ name: 'index.html', data: rebuilt.indexHtml }];
      if (rebuilt.stylesCss?.trim()) {
        files.push({ name: 'styles.css', data: rebuilt.stylesCss });
      }
      if (rebuilt.appJs?.trim()) {
        files.push({ name: 'app.js', data: rebuilt.appJs });
      }

      const deployed = await deployToNetlify({
        files,
        finalUrl: page.finalUrl,
      });

      return res.json({
        ok: true,
        url: deployed.url,
        adminUrl: deployed.adminUrl,
        siteName: deployed.siteName,
        aiNote: rebuilt.aiNote,
        usedAi: rebuilt.usedAi,
      });
    } catch (err) {
      if (
        reservation &&
        reservation.ok &&
        !reservation.bypass &&
        !reservation.unlimited &&
        userId
      ) {
        await releaseWebsiteBuild(userId).catch(() => {});
      }

      return res.status(500).json({
        ok: false,
        error: err?.message || friendlyError(err),
      });
    }
  });

  app.use('/webhook', webhookCallback(bot, 'express'));

  app.use((req, res) => res.status(404).json({ error: 'Not found' }));

  return app;
}

async function main() {
  console.log(`🛰️ Starting ${BRAND_NAME} by ${BRAND_OWNER}...`);

  if (!isGroqEnabled()) {
    console.warn('⚠️ GROQ_API_KEY missing — AI and AI rebuild disabled');
  } else {
    console.log(`🧠 Groq AI enabled (${process.env.GROQ_MODEL || 'auto'})`);
  }

  if (!isNetlifyEnabled()) {
    console.warn('⚠️ NETLIFY_AUTH_TOKEN missing — Netlify deploy disabled');
  } else {
    console.log('🌐 Netlify deploy enabled (auto-public)');
  }

  console.log(
    `🧮 Website limit: ${
      DAILY_WEBSITE_LIMIT <= 0 ? 'unlimited' : `${DAILY_WEBSITE_LIMIT} per ${WEBSITE_LIMIT_HOURS}h`
    } (${getLimitsBackend()}) · auto-build: ${AUTO_BUILD_WEBSITE ? 'ON' : 'OFF'}`
  );

  if (USE_WEBHOOK) {
    const app = createWebApp();

    await bot.init();
    await resolveChannel();
    await bot.api.setMyCommands([]).catch(() => {});
    await bot.api.setWebhook(WEBHOOK_URL, {
      drop_pending_updates: true,
      allowed_updates: ['message', 'callback_query', 'chat_member'],
    });

    console.log(`📡 Webhook set: ${WEBHOOK_URL}`);
    console.log(`🧊 3D web UI: ${PUBLIC_URL}`);
    console.log(`🔒 Force-join: ${REQUIRE_JOIN ? 'ON' : 'OFF'} → ${CHANNEL_ID}`);
    if (WA_OWNER_URL) {
      console.log(`💬 WhatsApp button → wa.me/${WA_OWNER_NUMBER}`);
    }

    app.listen(PORT, () => console.log(`🚀 Server listening on port ${PORT}`));
  } else {
    const app = createWebApp();
    app.listen(PORT, () =>
      console.log(`🚀 Web/3D server listening on http://localhost:${PORT}`)
    );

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
