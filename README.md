# Antigravity Model Usage Plugin

A local **Model Usage Monitor** MCP App plugin for Google Antigravity, mounted in the left sidebar under **Plugins**.

## Features

- **Live Account Quota**: Reads real-time 5-hour and weekly quota limits and reset countdowns via `agy usage --json` (with 60s in-memory + disk cache and non-blocking stale-while-revalidate startup).
- **Merged Local Token Analytics**: Scans both `~/.gemini/antigravity/brain` and `~/.gemini/antigravity-cli/brain` (`transcript.jsonl`), deduplicated by conversation ID with `mtime`/`size` caching.
- **Time Ranges & Model Breakdown**: Filter across `5h`, `24h`, `7d`, `30d`, and `All` with KPI cards (Total Tokens, Cache Hit Rate, New Input Tokens, Output Tokens) and per-model distribution bars.
- **Theme-Aware & Self-Contained**: Built with `@modelcontextprotocol/ext-apps` and bundled into a single CSP-clean HTML file (`dist/app.html`).

## Install

Copy this directory to `~/.gemini/config/plugins/model-usage`:

```bash
cp -r . ~/.gemini/config/plugins/model-usage
```

Antigravity discovers the plugin automatically without a restart.

## Development

Rebuild the single-file MCP App UI after editing `ui/src/*`:

```bash
cd ui
pnpm install
pnpm run build
```

`server.mjs` reads `dist/app.html` on every view open, so UI changes take effect immediately on reopen.

## License

[MIT + No Claude (MITNC-1.0)](LICENSE) Copyright (c) 2026 hoicau
