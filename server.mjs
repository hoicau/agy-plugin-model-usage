#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import readline from 'node:readline';

const execFileAsync = promisify(execFile);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const APP_URI = 'ui://model-usage/app.html';
const DEFAULT_HTML_PATH = path.join(__dirname, 'dist', 'app.html');

// Parse CLI args
let dataDir = path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'model-usage');
for (const arg of process.argv.slice(2)) {
  if (arg.startsWith('--data_dir=')) {
    dataDir = arg.slice('--data_dir='.length);
  }
}

const DEFAULT_SETTINGS = {
  autoRefresh: true,
};

function getSettingsPath() {
  return path.join(dataDir, 'settings.json');
}

function loadSettings() {
  try {
    const raw = fs.readFileSync(getSettingsPath(), 'utf8');
    const parsed = JSON.parse(raw);
    return {
      autoRefresh: typeof parsed.autoRefresh === 'boolean'
        ? parsed.autoRefresh
        : DEFAULT_SETTINGS.autoRefresh,
    };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

function saveSettings(partial) {
  const current = loadSettings();
  const next = {
    autoRefresh: typeof partial.autoRefresh === 'boolean'
      ? partial.autoRefresh
      : current.autoRefresh,
  };
  fs.mkdirSync(dataDir, { recursive: true });
  const target = getSettingsPath();
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
  fs.renameSync(tmp, target);
  return next;
}

// In-memory cache of parsed transcript.jsonl files keyed by absolute path
const fileCache = new Map();

// Persistent usage ledger keyed by convId so deleted conversations retain their usage history
const LEDGER_VERSION = 1;
const LEDGER_SYNC_INTERVAL_MS = 30_000;
let ledgerConversations = null;

function getUsageLedgerPath() {
  return path.join(dataDir, 'usage-ledger.json');
}

function loadUsageLedger() {
  const map = new Map();
  try {
    const raw = fs.readFileSync(getUsageLedgerPath(), 'utf8');
    const parsed = JSON.parse(raw);
    const convs = parsed && typeof parsed === 'object' ? parsed.conversations : null;
    if (convs && typeof convs === 'object') {
      for (const [convId, entries] of Object.entries(convs)) {
        if (!Array.isArray(entries)) continue;
        const records = [];
        for (const item of entries) {
          if (!Array.isArray(item) || item.length < 5) continue;
          const ts = Number(item[0]);
          const model = typeof item[1] === 'string' && item[1] ? item[1] : 'unrecorded';
          const input = Number(item[2] || 0);
          const cache = Number(item[3] || 0);
          const output = Number(item[4] || 0);
          if (!Number.isFinite(ts)) continue;
          if (input === 0 && cache === 0 && output === 0) continue;
          records.push({ convId, ts, model, input, cache, output });
        }
        if (records.length > 0) {
          map.set(convId, records);
        }
      }
    }
  } catch {
    // No ledger on disk yet or unreadable
  }
  return map;
}

function ensureUsageLedgerLoaded() {
  if (ledgerConversations === null) {
    ledgerConversations = loadUsageLedger();
  }
  return ledgerConversations;
}

function saveUsageLedger(map) {
  try {
    const conversations = {};
    for (const [convId, records] of map.entries()) {
      if (!records || records.length === 0) continue;
      conversations[convId] = records.map((r) => [r.ts, r.model, r.input, r.cache, r.output]);
    }
    fs.mkdirSync(dataDir, { recursive: true });
    const target = getUsageLedgerPath();
    const tmp = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(
      tmp,
      JSON.stringify({ version: LEDGER_VERSION, conversations }),
      'utf8',
    );
    fs.renameSync(tmp, target);
  } catch {
    // Non-fatal
  }
}

function recordsEqual(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i];
    const y = b[i];
    if (
      x.ts !== y.ts
      || x.model !== y.model
      || x.input !== y.input
      || x.cache !== y.cache
      || x.output !== y.output
    ) {
      return false;
    }
  }
  return true;
}

function mergeConversationRecords(existing, incoming) {
  if (!existing || existing.length === 0) return incoming;
  if (incoming.length >= existing.length) return incoming;

  // Preserve existing records if a transcript was truncated, and append any unseen records
  const counts = new Map();
  for (const r of existing) {
    const key = `${r.ts}|${r.model}|${r.input}|${r.cache}|${r.output}`;
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  const merged = [...existing];
  for (const r of incoming) {
    const key = `${r.ts}|${r.model}|${r.input}|${r.cache}|${r.output}`;
    const remaining = counts.get(key) || 0;
    if (remaining > 0) {
      counts.set(key, remaining - 1);
    } else {
      merged.push(r);
    }
  }
  return merged;
}

function getBrainDirs() {
  const geminiRoot = path.join(os.homedir(), '.gemini');
  const dirs = new Set();
  if (process.env.ANTIGRAVITY_APP_DATA_DIR) {
    dirs.add(path.join(process.env.ANTIGRAVITY_APP_DATA_DIR, 'brain'));
  }
  dirs.add(path.join(geminiRoot, 'antigravity', 'brain'));
  dirs.add(path.join(geminiRoot, 'antigravity-cli', 'brain'));
  return Array.from(dirs);
}

function parseTranscriptFile(filePath, convId) {
  const content = fs.readFileSync(filePath, 'utf8');
  const records = [];
  const lines = content.split('\n');
  for (const line of lines) {
    if (!line || line.charCodeAt(0) !== 123) continue; // fast skip non-JSON
    if (!line.includes('input_tokens') && !line.includes('output_tokens') && !line.includes('cache_read_tokens')) {
      continue;
    }
    try {
      const obj = JSON.parse(line);
      const input = Number(obj.input_tokens || 0);
      const cache = Number(obj.cache_read_tokens || 0);
      const output = Number(obj.output_tokens || 0);
      if (input === 0 && cache === 0 && output === 0) continue;
      const ts = obj.created_at ? Date.parse(obj.created_at) : NaN;
      if (!Number.isFinite(ts)) continue;
      const rawModel = typeof obj.model === 'string' && obj.model.trim()
        ? obj.model.trim()
        : typeof obj.model_id === 'string' && obj.model_id.trim()
          ? obj.model_id.trim()
          : typeof obj.model_name === 'string' && obj.model_name.trim()
            ? obj.model_name.trim()
            : '';

      let model = rawModel;
      if (!model) {
        if (obj.source === 'SYSTEM' && typeof obj.type === 'string' && obj.type.trim()) {
          model = `system:${obj.type.trim().toLowerCase()}`;
        } else {
          model = 'unrecorded';
        }
      }
      records.push({ convId, ts, model, input, cache, output });
    } catch {
      // Ignore malformed or partial line during concurrent writes
    }
  }
  return records;
}

function scanAllRecords() {
  const brainDirs = getBrainDirs();
  const seenPaths = new Set();
  // Deduplicate by convId across data roots (keep the most recently modified / largest transcript)
  const bestByConvId = new Map();

  for (const brainDir of brainDirs) {
    let entries = [];
    try {
      entries = fs.readdirSync(brainDir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const convId = entry.name;
      const transcriptPath = path.join(brainDir, convId, '.system_generated', 'logs', 'transcript.jsonl');
      let stat;
      try {
        stat = fs.statSync(transcriptPath);
      } catch {
        continue;
      }
      if (!stat.isFile()) continue;

      const existing = bestByConvId.get(convId);
      if (
        !existing
        || stat.size > existing.stat.size
        || (stat.size === existing.stat.size && stat.mtimeMs > existing.stat.mtimeMs)
      ) {
        bestByConvId.set(convId, { transcriptPath, stat, convId });
      }
    }
  }

  const ledger = ensureUsageLedgerLoaded();
  let ledgerDirty = false;

  for (const { transcriptPath, stat, convId } of bestByConvId.values()) {
    seenPaths.add(transcriptPath);
    const cached = fileCache.get(transcriptPath);
    let records;
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      records = cached.records;
    } else {
      try {
        records = parseTranscriptFile(transcriptPath, convId);
        fileCache.set(transcriptPath, { mtimeMs: stat.mtimeMs, size: stat.size, records });
      } catch {
        // Skip unreadable file
        continue;
      }
    }

    if (records.length > 0) {
      const existing = ledger.get(convId);
      const merged = mergeConversationRecords(existing, records);
      if (!recordsEqual(existing, merged)) {
        ledger.set(convId, merged);
        ledgerDirty = true;
      }
    }
  }

  // Prune removed files from the parse cache (their usage remains preserved in the ledger)
  for (const cachedPath of fileCache.keys()) {
    if (!seenPaths.has(cachedPath)) {
      fileCache.delete(cachedPath);
    }
  }

  if (ledgerDirty) {
    saveUsageLedger(ledger);
  }

  const allRecords = [];
  for (const records of ledger.values()) {
    for (const r of records) allRecords.push(r);
  }

  return allRecords;
}

const EFFORT_LEVELS = new Set([
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'thinking',
]);

const UPPERCASE_TOKENS = new Set(['gpt', 'oss', 'agy']);

function formatToken(part) {
  const lower = part.toLowerCase();
  if (UPPERCASE_TOKENS.has(lower)) return lower.toUpperCase();
  return part.charAt(0).toUpperCase() + part.slice(1);
}

function formatModelName(id) {
  if (!id || id === 'unrecorded') return 'Unrecorded (No Model ID)';
  if (id.startsWith('system:')) {
    const kind = id
      .slice('system:'.length)
      .split(/[-_]+/)
      .filter(Boolean)
      .map(formatToken)
      .join(' ');
    return kind ? `System ${kind}` : 'System';
  }

  const base = id.includes('/') ? id.split('/').pop() : id;
  const rawParts = base.split(/[-_]+/).filter(Boolean);
  if (rawParts.length === 0) return id;

  let effort = null;
  if (rawParts.length > 1 && EFFORT_LEVELS.has(rawParts[rawParts.length - 1].toLowerCase())) {
    effort = formatToken(rawParts.pop());
  }

  // Merge consecutive short numeric version segments (e.g., claude-opus-5-5 -> 5.5)
  const merged = [];
  for (const part of rawParts) {
    if (
      merged.length > 0
      && /^\d{1,2}$/.test(part)
      && /^\d{1,2}(\.\d{1,2})*$/.test(merged[merged.length - 1])
    ) {
      merged[merged.length - 1] = `${merged[merged.length - 1]}.${part}`;
    } else {
      merged.push(formatToken(part));
    }
  }

  const label = merged.join(' ');
  if (!label) return id;
  return effort ? `${label} (${effort})` : label;
}

const RANGE_MS = {
  '5h': 5 * 3600 * 1000,
  '24h': 24 * 3600 * 1000,
  '7d': 7 * 24 * 3600 * 1000,
  '30d': 30 * 24 * 3600 * 1000,
  'all': Infinity,
};

function computeRangeSummary(records, now, rangeKey) {
  const key = Object.prototype.hasOwnProperty.call(RANGE_MS, rangeKey) ? rangeKey : '24h';
  const windowMs = RANGE_MS[key];
  const cutoff = Number.isFinite(windowMs) ? now - windowMs : -Infinity;

  let calls = 0;
  let inputTokens = 0;
  let cacheReadTokens = 0;
  let outputTokens = 0;
  const convSet = new Set();
  const byModel = new Map();

  for (const r of records) {
    if (r.ts < cutoff) continue;
    calls += 1;
    inputTokens += r.input;
    cacheReadTokens += r.cache;
    outputTokens += r.output;
    convSet.add(r.convId);

    let m = byModel.get(r.model);
    if (!m) {
      m = {
        id: r.model,
        name: formatModelName(r.model),
        calls: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
      };
      byModel.set(r.model, m);
    }
    m.calls += 1;
    m.inputTokens += r.input;
    m.cacheReadTokens += r.cache;
    m.outputTokens += r.output;
    m.totalTokens += r.input + r.cache + r.output;
  }

  const totalTokens = inputTokens + cacheReadTokens + outputTokens;
  const cacheDenominator = inputTokens + cacheReadTokens;
  const cacheHitRate = cacheDenominator > 0 ? (cacheReadTokens / cacheDenominator) * 100 : 0;

  const models = Array.from(byModel.values())
    .sort((a, b) => b.totalTokens - a.totalTokens)
    .map((m) => ({
      ...m,
      percentage: totalTokens > 0 ? (m.totalTokens / totalTokens) * 100 : 0,
    }));

  return {
    range: key,
    totalTokens,
    calls,
    conversations: convSet.size,
    cacheHitRate,
    cacheReadTokens,
    inputTokens,
    outputTokens,
    models,
  };
}

function formatCompact(n) {
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
}

const QUOTA_CACHE_TTL_MS = 60_000;
const QUOTA_ERROR_TTL_MS = 15_000;
let quotaCache = null;
let quotaInFlight = null;

function getQuotaCachePath() {
  return path.join(dataDir, 'quota-cache.json');
}

function loadDiskQuotaCache() {
  try {
    const raw = fs.readFileSync(getQuotaCachePath(), 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && Array.isArray(parsed.groups) && parsed.groups.length > 0) {
      const fetchedAt = Number(parsed.fetchedAt || 0);
      const isStillFresh = Number.isFinite(fetchedAt) && (Date.now() - fetchedAt < QUOTA_CACHE_TTL_MS);
      return {
        ...parsed,
        fetchedAt,
        status: isStillFresh ? 'ok' : 'stale',
      };
    }
  } catch {
    // No disk cache yet
  }
  return null;
}

function saveDiskQuotaCache(payload) {
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    const target = getQuotaCachePath();
    const tmp = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(payload), 'utf8');
    fs.renameSync(tmp, target);
  } catch {
    // Non-fatal
  }
}

// Hydrate cache from disk immediately on startup
quotaCache = loadDiskQuotaCache();

function resolveAgyBinary() {
  const home = os.homedir();
  const candidates = [
    path.join(home, '.local', 'bin', 'agy'),
    path.join(home, '.gemini', 'bin', 'agy'),
    '/usr/local/bin/agy',
    '/usr/bin/agy',
  ];
  for (const p of candidates) {
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return p;
    } catch {
      // continue
    }
  }
  return 'agy';
}

function normalizeQuotaPayload(raw, fetchedAt) {
  const data = raw?.command?.data;
  if (!data || !Array.isArray(data.groups)) {
    throw new Error('Unexpected response format from agy usage');
  }
  const windowOrder = { '5h': 0, 'weekly': 1 };
  const groups = data.groups.map((g) => {
    const buckets = (Array.isArray(g.buckets) ? g.buckets : [])
      .map((b) => {
        const remFrac = Number.isFinite(Number(b.remaining_fraction))
          ? Math.max(0, Math.min(1, Number(b.remaining_fraction)))
          : 0;
        const parsedReset = b.reset_time ? Date.parse(b.reset_time) : NaN;
        const resetAt = Number.isFinite(parsedReset) && parsedReset > 86_400_000 ? parsedReset : null;
        return {
          id: String(b.id || ''),
          name: String(b.name || ''),
          window: String(b.window || ''),
          remainingFraction: remFrac,
          remainingPct: remFrac * 100,
          usedPct: (1 - remFrac) * 100,
          resetAt,
        };
      })
      .sort((a, b) => (windowOrder[a.window] ?? 99) - (windowOrder[b.window] ?? 99));

    return {
      name: String(g.name || 'Models'),
      buckets,
    };
  });

  return {
    status: 'ok',
    fetchedAt,
    error: null,
    groups,
  };
}

function startRealtimeQuotaFetch() {
  if (quotaInFlight) {
    return quotaInFlight;
  }

  quotaInFlight = (async () => {
    const fetchedAt = Date.now();
    try {
      const agyBin = resolveAgyBinary();
      const { stdout } = await execFileAsync(agyBin, ['usage', '--json'], {
        timeout: 10_000,
        maxBuffer: 2 * 1024 * 1024,
        env: {
          ...process.env,
          PATH: `${path.join(os.homedir(), '.local', 'bin')}:${path.join(os.homedir(), '.gemini', 'bin')}:${process.env.PATH || ''}`,
        },
      });
      const trimmed = stdout.trim();
      const jsonStart = trimmed.indexOf('{');
      if (jsonStart < 0) {
        throw new Error('No JSON payload returned by agy usage');
      }
      const parsed = JSON.parse(trimmed.slice(jsonStart));
      if (parsed.status && parsed.status !== 'SUCCESS') {
        throw new Error(parsed.response || `agy usage returned status ${parsed.status}`);
      }
      quotaCache = normalizeQuotaPayload(parsed, fetchedAt);
      saveDiskQuotaCache(quotaCache);
      return quotaCache;
    } catch (err) {
      const errMsg = err?.stderr?.trim() || err?.message || 'Failed to run agy usage';
      const prevGroups = quotaCache?.groups || [];
      quotaCache = {
        status: prevGroups.length > 0 ? 'stale' : 'error',
        fetchedAt,
        error: errMsg,
        groups: prevGroups,
      };
      return quotaCache;
    } finally {
      quotaInFlight = null;
    }
  })();

  return quotaInFlight;
}

async function fetchRealtimeQuota({ force = false, wait = true } = {}) {
  const now = Date.now();
  const isFresh = Boolean(
    quotaCache
    && quotaCache.status === 'ok'
    && (now - quotaCache.fetchedAt < QUOTA_CACHE_TTL_MS),
  );
  const isRecentError = Boolean(
    quotaCache
    && quotaCache.status !== 'ok'
    && (now - quotaCache.fetchedAt < QUOTA_ERROR_TTL_MS),
  );

  if (!force && (isFresh || isRecentError)) {
    return { ...quotaCache, refreshing: Boolean(quotaInFlight) };
  }

  const promise = startRealtimeQuotaFetch();

  if (wait) {
    const result = await promise;
    return { ...result, refreshing: false };
  }

  if (quotaCache) {
    return { ...quotaCache, refreshing: true };
  }
  return {
    status: 'loading',
    fetchedAt: 0,
    error: null,
    groups: [],
    refreshing: true,
  };
}

async function buildUsagePayload(range = '24h', { forceQuota = false, waitForQuota = false } = {}) {
  const now = Date.now();
  const settings = loadSettings();
  const records = scanAllRecords();
  const realtimeQuota = await fetchRealtimeQuota({ force: forceQuota, wait: waitForQuota });
  const summary = computeRangeSummary(records, now, range);

  const liveLines = realtimeQuota.groups.map((g) => {
    const parts = g.buckets.map((b) => `${b.window}: ${b.remainingPct.toFixed(1)}% left`);
    return `Live Quota (${g.name}): ${parts.join(', ')}`;
  });

  const textSummary = [
    `Model Usage Summary (${summary.range})`,
    ...liveLines,
    `Selected range (${summary.range}): ${formatCompact(summary.totalTokens)} total tokens across ${summary.calls} calls in ${summary.conversations} conversations (cache hit ${summary.cacheHitRate.toFixed(1)}%).`,
  ].join('\n');

  return {
    textSummary,
    structuredContent: {
      updatedAt: now,
      settings,
      realtimeQuota,
      summary,
    },
  };
}

function readAppHtml() {
  const htmlPath = process.env.MODEL_USAGE_APP_HTML || DEFAULT_HTML_PATH;
  return fs.readFileSync(htmlPath, 'utf8');
}

const TOOLS = [
  {
    name: 'open_model_usage',
    title: 'Model Usage',
    description: 'Open the Model Usage Monitor dashboard showing live account quota, token usage breakdown, cache hit rate, and per-model distribution.',
    inputSchema: {
      type: 'object',
      properties: {
        range: {
          type: 'string',
          enum: ['5h', '24h', '7d', '30d', 'all'],
          description: 'Initial analysis time range (default: 24h)',
        },
      },
      additionalProperties: false,
    },
    _meta: {
      ui: {
        resourceUri: APP_URI,
      },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'global', title: 'Model Usage' },
          { type: 'aux_pane', title: 'Model Usage' },
        ],
      },
    },
  },
  {
    name: 'get_usage_data',
    title: 'Get Usage Data',
    description: 'Fetch latest live quota and local model usage statistics for the dashboard.',
    inputSchema: {
      type: 'object',
      properties: {
        range: {
          type: 'string',
          enum: ['5h', '24h', '7d', '30d', 'all'],
        },
        forceQuota: {
          type: 'boolean',
          description: 'Bypass cache and fetch fresh real-time quota from agy usage',
        },
        waitForQuota: {
          type: 'boolean',
          description: 'Wait for in-flight or fresh real-time quota fetch before returning',
        },
      },
      additionalProperties: false,
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
  {
    name: 'save_usage_settings',
    title: 'Save Usage Settings',
    description: 'Persist dashboard preferences.',
    inputSchema: {
      type: 'object',
      properties: {
        autoRefresh: { type: 'boolean' },
        range: {
          type: 'string',
          enum: ['5h', '24h', '7d', '30d', 'all'],
        },
      },
      additionalProperties: false,
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
];

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function sendResult(id, result) {
  send({ jsonrpc: '2.0', id, result });
}

function sendError(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

async function handleRequest(msg) {
  const { id, method, params = {} } = msg;

  // Notifications have no id
  if (id === undefined || id === null) {
    return;
  }

  try {
    switch (method) {
      case 'initialize': {
        sendResult(id, {
          protocolVersion: params.protocolVersion || '2025-03-26',
          capabilities: {
            tools: {},
            resources: {},
          },
          serverInfo: {
            name: 'model-usage',
            version: '1.2.0',
          },
        });
        return;
      }

      case 'ping': {
        sendResult(id, {});
        return;
      }

      case 'tools/list': {
        sendResult(id, { tools: TOOLS });
        return;
      }

      case 'tools/call': {
        const toolName = params.name;
        const args = params.arguments || {};

        if (toolName === 'open_model_usage') {
          const range = typeof args.range === 'string' ? args.range : '24h';
          const { textSummary, structuredContent } = await buildUsagePayload(range, {
            forceQuota: false,
            waitForQuota: false,
          });
          sendResult(id, {
            content: [{ type: 'text', text: textSummary }],
            structuredContent,
          });
          return;
        }

        if (toolName === 'get_usage_data') {
          const range = typeof args.range === 'string' ? args.range : '24h';
          const forceQuota = Boolean(args.forceQuota);
          const waitForQuota = args.waitForQuota !== undefined ? Boolean(args.waitForQuota) : forceQuota;
          const { textSummary, structuredContent } = await buildUsagePayload(range, {
            forceQuota,
            waitForQuota,
          });
          sendResult(id, {
            content: [{ type: 'text', text: textSummary }],
            structuredContent,
          });
          return;
        }

        if (toolName === 'save_usage_settings') {
          saveSettings(args);
          const range = typeof args.range === 'string' ? args.range : '24h';
          const { textSummary, structuredContent } = await buildUsagePayload(range, {
            forceQuota: false,
            waitForQuota: false,
          });
          sendResult(id, {
            content: [{ type: 'text', text: textSummary }],
            structuredContent,
          });
          return;
        }

        sendError(id, -32601, `Unknown tool: ${toolName}`);
        return;
      }

      case 'resources/list': {
        sendResult(id, {
          resources: [
            {
              uri: APP_URI,
              name: 'Model Usage Dashboard',
              description: 'Interactive local model token usage and live account quota dashboard',
              mimeType: 'text/html;profile=mcp-app',
              _meta: {
                ui: {
                  prefersBorder: false,
                },
              },
            },
          ],
        });
        return;
      }

      case 'resources/read': {
        if (params.uri !== APP_URI) {
          sendError(id, -32602, `Unknown resource URI: ${params.uri}`);
          return;
        }
        const html = readAppHtml();
        sendResult(id, {
          contents: [
            {
              uri: APP_URI,
              mimeType: 'text/html;profile=mcp-app',
              text: html,
              _meta: {
                ui: {
                  prefersBorder: false,
                },
              },
            },
          ],
        });
        return;
      }

      default: {
        sendError(id, -32601, `Method not found: ${method}`);
      }
    }
  } catch (err) {
    process.stderr.write(`[model-usage] Error handling ${method}: ${err?.stack || err}\n`);
    sendError(id, -32603, err?.message || 'Internal error');
  }
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch (err) {
    process.stderr.write(`[model-usage] Invalid JSON: ${err.message}\n`);
    return;
  }
  handleRequest(msg);
});

// Pre-warm transcript cache, persistent ledger, and live quota shortly after startup
setTimeout(() => {
  try {
    scanAllRecords();
  } catch {
    // ignore
  }
  const isFresh = Boolean(
    quotaCache
    && quotaCache.status === 'ok'
    && (Date.now() - quotaCache.fetchedAt < QUOTA_CACHE_TTL_MS),
  );
  if (!isFresh) {
    void startRealtimeQuotaFetch();
  }
}, 100).unref();

// Periodically sync transcripts into the persistent ledger so deleted conversations are not lost
setInterval(() => {
  try {
    scanAllRecords();
  } catch {
    // ignore
  }
}, LEDGER_SYNC_INTERVAL_MS).unref();
