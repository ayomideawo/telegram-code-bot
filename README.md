# FETCH v2.0 Telegram Bot

Paste any website URL and get its code back:
- Beautified HTML
- Deobfuscated JavaScript
- Cleaned CSS
- `<pre><code>` blocks
- Framework detection (React, Next, Vue, Tailwind, WordPress, etc.)
- Obfuscation analysis (Base64, hex, unicode, eval, `_0x`)
- Full URL map
- Channel join gate (`@Xitexee`)
- Channel join notifications
- WhatsApp Owner button

## Environment variables

Set these in Render → Environment:

- `TELEGRAM_BOT_TOKEN` (required)
- `CHANNEL_USERNAME=Xitexee`
- `CHANNEL_URL=https://t.me/Xitexee`
- `REQUIRE_JOIN=true`
- `NOTIFY_ON_JOIN=true`
- `OWNER_WHATSAPP=07076059940`
- `BOT_BRAND_NAME=FETCH v2.0`
- `BOT_BRAND_OWNER=ayocodes`
- `NODE_VERSION=20`

Make sure the bot is an **admin** in `@Xitexee` with permission to post messages.

## Deploy on Render

1. Connect repo
2. Build: `npm install`
3. Start: `npm start`
4. Add env vars
5. Deploy
