# FETCH v2.0 — Telegram Bot + 3D Website Cloner

A production-ready Telegram bot and 3D WebGL web app that scrapes any website, beautifies and analyzes its code, rebuilds it with **Groq AI**, and automatically hosts it publicly on **Netlify** (limited to **1 AI website build per user per 24 hours**).

Built with Node.js, GrammY, Cheerio, js-beautify, Groq API, Netlify Deploy API, Upstash Redis, and Three.js.

---

## ✨ Features

### 🔗 Code Extraction & Analysis
- Paste any `http://` or `https://` link in Telegram (or on the 3D website).
- Extracts and beautifies:
  - Full **HTML** source (2-space indent)
  - Inline + linked **JavaScript**
  - Inline + linked **CSS**
  - `<pre><code>` code blocks
  - Complete **URL map**
- Detects frameworks (React, Next.js, Vue, Nuxt, Angular, Svelte, Tailwind, Bootstrap, jQuery, WordPress, Webflow, Wix, Squarespace, Astro, Shopify, Cloudflare).
- Obfuscation analysis: Base64 strings, hex/unicode escapes, `eval()`, `debugger`, `_0x` obfuscator detection, and minified-script detection.
- SSRF protection (blocks localhost, private IPv4/IPv6 ranges) and response size/time limits.

### 🌐 AI Website Rebuild & Netlify Auto-Host
- Uses **Groq AI** to rebuild extracted websites into clean, standalone static sites (`index.html`, `styles.css`, `app.js`).
- Automatically uploads the rebuilt site to **Netlify** and forces it **public** (clears password/SSO, waits for live publish).
- Sends back:
  - Live public URL: `https://...netlify.app`
  - Netlify Admin link
  - Downloadable `.zip` archive
- Deterministic local fallback rebuild if Groq or page size limits are hit.

### ⏳ 1 AI Website Per Day Limit
- Enforced per user (`WEBSITE_DAILY_LIMIT=1` per `WEBSITE_LIMIT_HOURS=24`).
- Failed Groq/Netlify builds are **automatically refunded**.
- Uses **Upstash Redis REST** for persistent limits across Render restarts/sleeps, with local file fallback.
- Users in `ALLOWED_USERS` bypass limits.
- `AUTO_BUILD_WEBSITE=true` builds and hosts the site automatically when a link is sent.

### 🤖 Groq AI Assistant
- `/ai <question>` or `ai <question>` — general AI answers.
- **🤖 Groq Summary** button after extraction — explains what the site does and how it is built.
- Dynamic Groq model discovery (`/models`) with automatic fallback to live models (avoids deprecated model errors).

### 🔒 Force-Join Channel & Private Website Code
- Users must join **@Xitexee** before using the bot or website.
- Bot must be **Admin** in the channel to verify membership and receive `chat_member` join events.
- Channel join notifications include member name, username, channel member count, and **Get Private Code** / **Use Bot** buttons.
- New members who started the bot also receive their private website code via DM automatically.
- Private codes (`XTX-XXXX-XXXX`) are stateless HMAC-signed, valid while the user remains in the channel.
- Website unlock issues a 24-hour signed session token.

### 🧊 3D WebGL Website & Animated GIF
- **`3d.html`**: Three.js 3D scene (rotating icosahedron, counter-rotating octahedron, pulsing core, orbit rings, particle starfield, pointer parallax, 3D tilt card).
- Includes the **Private Code Lock Screen** + protected `/api/extract` and `/api/rebuild`.
- **`gif3d.js`**: Pure-Node 3D wireframe GIF generator sent as an animation on `/start`.

### 💬 Owner WhatsApp Button
- One-tap **💬 WhatsApp Owner** button opens WhatsApp chat with `07076059940` (auto-normalized to `2347076059940`) and a prefilled message.

### 🛡️ Reliability & Anti-Crash
- Per-user rate limit (8s between URL extractions).
- Graceful error handling for bad URLs, binary files, timeouts, SSL errors, and blocked sites.
- No native addons / no Puppeteer — lightweight enough for Render free tier.

---

## 📁 Project Structure

```text
telegram-code-bot/
├── index.js          # Bot setup, webhook/polling, Express server, commands, callbacks
├── extractor.js      # Fetching, Cheerio HTML parsing, framework & obfuscation analysis
├── groq.js           # Groq API chat, live model discovery, AI website rebuild + fallback
├── netlify.js        # Pure-Node ZIP builder, Netlify Deploy API, force-public flow
├── limits.js         # Daily website quota (Upstash Redis REST + local fallback)
├── accessStore.js    # Stateless HMAC private codes & 24h website session tokens
├── gif3d.js          # Pure-Node rotating 3D wireframe GIF generator
├── 3d.html           # Three.js 3D Code Extractor web UI + lock screen
├── package.json
├── render.yaml
├── .env.example
├── .gitignore
└── README.md
