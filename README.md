# Telegram Code Extractor Bot

Send a website URL → get back the site's code.

A Telegram bot that fetches any webpage and returns:
- 📄 Full HTML source (`.html`)
- 📜 Inline JavaScript (`.js`)
- 🎨 Inline CSS (`.css`)
- 🧩 `<pre><code>` blocks (`.txt` or text message)
- 🔗 List of linked CSS/JS files (and optionally downloads them)

## Features

- Works with any `http://` or `https://` URL
- Auto-detects content type — handles HTML, JSON, XML, plain text
- Blocks private/internal URLs (SSRF protection)
- Per-user rate limiting
- 5 MB response cap, 30 s timeout
- Friendly error messages
- Optional user allowlist via `ALLOWED_USERS`
- Webhook mode for Render free tier, polling for local dev

## Commands

| Command | What it does |
|---|---|
| Send a URL | Full extraction (HTML + inline + code blocks + linked list) |
| `/html <url>` | Only the HTML source |
| `/code <url>` | Only the code blocks |
| `/full <url>` | Also downloads linked CSS/JS (max 10 each) |
| `/ping` | Health check |
| `/help` | Show help |

## Setup

### 1. Create a Telegram bot

1. Open Telegram, message [@BotFather](https://t.me/BotFather)
2. Send `/newbot` and follow prompts
3. Copy the token it gives you

### 2. Local run (polling mode)

```bash
git clone https://github.com/YOUR_USERNAME/telegram-code-bot
cd telegram-code-bot
npm install
cp .env.example .env
# Edit .env — set TELEGRAM_BOT_TOKEN
npm start
