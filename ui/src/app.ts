import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

type RangeKey = '5h' | '24h' | '7d' | '30d' | 'all';

interface UsageSettings {
  autoRefresh: boolean;
}

interface ModelItem {
  id: string;
  name: string;
  calls: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  totalTokens: number;
  percentage: number;
}

interface LiveQuotaBucket {
  id: string;
  name: string;
  window: string;
  remainingFraction: number;
  remainingPct: number;
  usedPct: number;
  resetAt: number | null;
}

interface LiveQuotaGroup {
  name: string;
  buckets: LiveQuotaBucket[];
}

interface RealtimeQuota {
  status: 'ok' | 'stale' | 'error' | 'loading';
  fetchedAt: number;
  error: string | null;
  groups: LiveQuotaGroup[];
  refreshing?: boolean;
}

interface UsagePayload {
  updatedAt: number;
  settings: UsageSettings;
  realtimeQuota?: RealtimeQuota;
  summary: {
    range: RangeKey;
    totalTokens: number;
    calls: number;
    conversations: number;
    cacheHitRate: number;
    cacheReadTokens: number;
    inputTokens: number;
    outputTokens: number;
    models: ModelItem[];
  };
}

const MODEL_COLORS = [
  '#3b82f6', // blue
  '#a855f7', // purple
  '#10b981', // emerald
  '#f59e0b', // amber
  '#ec4899', // pink
  '#06b6d4', // cyan
  '#6366f1', // indigo
  '#f43f5e', // rose
];

const app = new App({ name: 'Model Usage', version: '1.2.0' }, {});

let currentRange: RangeKey = '24h';
let hasRendered = false;
let autoRefreshTimer: number | null = null;
let autoRefreshActive: boolean | null = null;
let requestSeq = 0;
let quotaPollInFlight = false;

const el = <T extends HTMLElement>(id: string): T => {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing element #${id}`);
  return node as T;
};

function formatTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
}

function formatShortTime(ts: number): string {
  try {
    return new Intl.DateTimeFormat('en-US', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
    }).format(new Date(ts));
  } catch {
    return new Date(ts).toLocaleTimeString();
  }
}

function plural(n: number, singular: string, pluralForm = `${singular}s`): string {
  return `${n} ${n === 1 ? singular : pluralForm}`;
}

function statusClass(remainingPct: number): string {
  if (remainingPct <= 15) return 'danger';
  if (remainingPct <= 40) return 'warn';
  return '';
}

function renderModels(models: ModelItem[]) {
  const container = el<HTMLElement>('models-list');
  container.innerHTML = '';

  if (!models || models.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = 'No model usage recorded in this time range';
    container.appendChild(empty);
    return;
  }

  models.forEach((m, idx) => {
    const color = MODEL_COLORS[idx % MODEL_COLORS.length];
    const row = document.createElement('div');
    row.className = 'model-row';

    const top = document.createElement('div');
    top.className = 'model-row-top';

    const nameWrap = document.createElement('div');
    nameWrap.className = 'model-name-wrap';

    const dot = document.createElement('span');
    dot.className = 'model-dot';
    dot.style.backgroundColor = color;

    const nameText = document.createElement('span');
    nameText.textContent = m.name;

    nameWrap.appendChild(dot);
    nameWrap.appendChild(nameText);

    const totalWrap = document.createElement('div');
    totalWrap.className = 'model-total';
    const pctStr = m.percentage >= 10
      ? m.percentage.toFixed(1).replace(/\.0$/, '')
      : m.percentage.toFixed(1);
    totalWrap.appendChild(document.createTextNode(formatTokens(m.totalTokens)));
    const pctSpan = document.createElement('span');
    pctSpan.className = 'model-pct';
    pctSpan.textContent = `(${pctStr}%)`;
    totalWrap.appendChild(pctSpan);

    top.appendChild(nameWrap);
    top.appendChild(totalWrap);

    const track = document.createElement('div');
    track.className = 'model-bar-track';

    const fill = document.createElement('div');
    fill.className = 'model-bar-fill';
    fill.style.backgroundColor = color;
    const widthPct = m.totalTokens > 0 ? Math.max(1.5, Math.min(100, m.percentage)) : 0;
    fill.style.width = `${widthPct.toFixed(2)}%`;
    track.appendChild(fill);

    const meta = document.createElement('div');
    meta.className = 'model-meta';
    const metaItems = [
      plural(m.calls, 'call'),
      `Input ${formatTokens(m.inputTokens)}`,
      `Cache ${formatTokens(m.cacheReadTokens)}`,
      `Output ${formatTokens(m.outputTokens)}`,
    ];
    metaItems.forEach((text) => {
      const span = document.createElement('span');
      span.textContent = text;
      meta.appendChild(span);
    });

    row.appendChild(top);
    row.appendChild(track);
    row.appendChild(meta);
    container.appendChild(row);
  });
}

function showError(msg: string | null) {
  const banner = el<HTMLElement>('error-banner');
  if (!msg) {
    banner.hidden = true;
    banner.textContent = '';
  } else {
    banner.hidden = false;
    banner.textContent = msg;
  }
}

function formatLiveReset(bucket: LiveQuotaBucket, now: number): string {
  if (!bucket.resetAt) {
    return 'Full capacity (100% available)';
  }
  const diffMs = Math.max(0, bucket.resetAt - now);
  if (diffMs === 0) {
    return 'Resetting shortly';
  }
  const totalMinutes = Math.max(1, Math.ceil(diffMs / 60_000));
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const mins = totalMinutes % 60;

  const parts: string[] = [];
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0) parts.push(`${hours}h`);
  if (days === 0 && mins > 0) parts.push(`${mins}m`);
  if (parts.length === 0) parts.push('<1m');

  const clock = bucket.window === '5h' ? ` (${formatShortTime(bucket.resetAt)})` : '';
  return `Full refresh in ${parts.join(' ')}${clock}`;
}

function renderLiveQuota(quota: RealtimeQuota | undefined, now: number) {
  const container = el<HTMLElement>('live-quota-groups');
  container.innerHTML = '';

  if (!quota) {
    const note = document.createElement('div');
    note.className = 'live-error-note';
    note.textContent = 'Real-time quota is unavailable.';
    container.appendChild(note);
    return;
  }

  if (!quota.groups || quota.groups.length === 0) {
    const note = document.createElement('div');
    note.className = 'live-error-note';
    note.textContent = quota.status === 'loading'
      ? 'Fetching real-time account quota...'
      : quota.error
        ? `Unable to read live quota: ${quota.error}`
        : 'No live quota groups returned.';
    container.appendChild(note);
    return;
  }

  quota.groups.forEach((group) => {
    const card = document.createElement('article');
    card.className = 'live-group-card';

    const title = document.createElement('div');
    title.className = 'live-group-title';
    title.textContent = group.name;
    card.appendChild(title);

    const bucketsWrap = document.createElement('div');
    bucketsWrap.className = 'live-buckets';

    group.buckets.forEach((bucket) => {
      const cls = statusClass(bucket.remainingPct);
      const item = document.createElement('div');
      item.className = 'live-bucket';

      const windowTitle = bucket.window === '5h'
        ? '5-Hour Limit'
        : bucket.window === 'weekly'
          ? 'Weekly Limit'
          : bucket.name;

      const top = document.createElement('div');
      top.className = 'live-bucket-top';

      const label = document.createElement('span');
      label.className = 'live-bucket-label';
      label.textContent = windowTitle;

      const pct = document.createElement('span');
      pct.className = `live-bucket-pct ${cls}`.trim();
      pct.textContent = `${bucket.remainingPct.toFixed(1)}% left`;

      top.appendChild(label);
      top.appendChild(pct);

      const track = document.createElement('div');
      track.className = 'progress-track';
      const fill = document.createElement('div');
      fill.className = `progress-fill ${cls}`.trim();
      fill.style.width = `${Math.max(0, Math.min(100, bucket.usedPct)).toFixed(1)}%`;
      track.appendChild(fill);

      const meta = document.createElement('div');
      meta.className = 'live-bucket-meta';

      const usedSpan = document.createElement('span');
      usedSpan.textContent = `Used ${bucket.usedPct.toFixed(1)}%`;

      const resetSpan = document.createElement('span');
      resetSpan.textContent = formatLiveReset(bucket, now);

      meta.appendChild(usedSpan);
      meta.appendChild(resetSpan);

      item.appendChild(top);
      item.appendChild(track);
      item.appendChild(meta);
      bucketsWrap.appendChild(item);
    });

    card.appendChild(bucketsWrap);
    container.appendChild(card);
  });

  if (quota.error && quota.status === 'stale') {
    const note = document.createElement('div');
    note.className = 'live-error-note';
    note.textContent = `Showing cached quota (latest check failed: ${quota.error})`;
    container.appendChild(note);
  }
}

function render(data: UsagePayload) {
  hasRendered = true;
  currentRange = data.summary.range;

  const autoToggle = el<HTMLInputElement>('auto-refresh-toggle');
  autoToggle.checked = data.settings.autoRefresh;
  syncAutoRefreshTimer(data.settings.autoRefresh);

  renderLiveQuota(data.realtimeQuota, data.updatedAt);

  document.querySelectorAll<HTMLButtonElement>('.range-tab').forEach((btn) => {
    const active = btn.dataset.range === currentRange;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });

  const s = data.summary;
  el<HTMLElement>('kpi-total').textContent = formatTokens(s.totalTokens);
  el<HTMLElement>('kpi-total-sub').textContent =
    `${plural(s.calls, 'call')} · ${plural(s.conversations, 'conversation')}`;
  el<HTMLElement>('kpi-cache-rate').textContent = `${s.cacheHitRate.toFixed(1)}%`;
  el<HTMLElement>('kpi-cache-sub').textContent = `Cache read ${formatTokens(s.cacheReadTokens)}`;
  el<HTMLElement>('kpi-input').textContent = formatTokens(s.inputTokens);
  el<HTMLElement>('kpi-output').textContent = formatTokens(s.outputTokens);

  renderModels(s.models);
  showError(null);

  if (data.realtimeQuota?.refreshing && !quotaPollInFlight) {
    void pollLiveQuota();
  }
}

function syncAutoRefreshTimer(enabled: boolean) {
  if (autoRefreshActive === enabled) return;
  autoRefreshActive = enabled;
  if (autoRefreshTimer !== null) {
    window.clearInterval(autoRefreshTimer);
    autoRefreshTimer = null;
  }
  if (enabled) {
    autoRefreshTimer = window.setInterval(() => {
      void fetchUsage(currentRange, { silent: true });
    }, 15_000);
  }
}

async function pollLiveQuota() {
  if (quotaPollInFlight) return;
  quotaPollInFlight = true;
  try {
    const result = await app.callServerTool({
      name: 'get_usage_data',
      arguments: { range: currentRange, forceQuota: false, waitForQuota: true },
    });
    const payload = result?.structuredContent as UsagePayload | undefined;
    if (payload?.realtimeQuota) {
      // Update live quota in place without clobbering the user's active range tab
      renderLiveQuota(payload.realtimeQuota, payload.updatedAt);
    }
  } catch {
    // Non-fatal background poll
  } finally {
    quotaPollInFlight = false;
  }
}

async function fetchUsage(
  range: RangeKey,
  options: { silent?: boolean; forceQuota?: boolean } = {},
) {
  const { silent = false, forceQuota = false } = options;
  const seq = ++requestSeq;
  const refreshBtn = el<HTMLButtonElement>('refresh-btn');
  if (!silent) {
    refreshBtn.disabled = true;
    refreshBtn.textContent = 'Refreshing...';
  }
  try {
    const result = await app.callServerTool({
      name: 'get_usage_data',
      arguments: { range, forceQuota, waitForQuota: forceQuota },
    });
    if (seq !== requestSeq) return; // Discard stale response superseded by newer request
    const payload = result?.structuredContent as UsagePayload | undefined;
    if (payload) {
      render(payload);
    }
  } catch (err) {
    if (seq === requestSeq && !silent) {
      showError(`Failed to fetch usage data: ${err instanceof Error ? err.message : String(err)}`);
    }
  } finally {
    if (seq === requestSeq && !silent) {
      refreshBtn.disabled = false;
      refreshBtn.textContent = 'Refresh';
    }
  }
}

async function persistSettings(partial: Partial<UsageSettings>) {
  try {
    const result = await app.callServerTool({
      name: 'save_usage_settings',
      arguments: { ...partial, range: currentRange },
    });
    const payload = result?.structuredContent as UsagePayload | undefined;
    if (payload) {
      render(payload);
    }
  } catch (err) {
    showError(`Failed to save settings: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function setupInteractions() {
  el<HTMLButtonElement>('refresh-btn').addEventListener('click', () => {
    void fetchUsage(currentRange, { silent: false, forceQuota: true });
  });

  el<HTMLInputElement>('auto-refresh-toggle').addEventListener('change', (e) => {
    const checked = (e.currentTarget as HTMLInputElement).checked;
    syncAutoRefreshTimer(checked);
    void persistSettings({ autoRefresh: checked });
  });

  el<HTMLElement>('range-tabs').addEventListener('click', (e) => {
    const target = (e.target as HTMLElement).closest<HTMLButtonElement>('.range-tab');
    if (!target) return;
    const range = target.dataset.range as RangeKey | undefined;
    if (!range || range === currentRange) return;
    currentRange = range;
    document.querySelectorAll<HTMLButtonElement>('.range-tab').forEach((btn) => {
      const active = btn.dataset.range === range;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
    });
    void fetchUsage(range, { silent: false, forceQuota: false });
  });
}

function applyTheme(theme?: string) {
  if (theme === 'light' || theme === 'dark') {
    applyDocumentTheme(theme);
    document.documentElement.setAttribute('data-theme', theme);
  }
}

// Register MCP App handlers BEFORE connect()
app.ontoolinput = ({ arguments: args }) => {
  if (args && typeof (args as { range?: unknown }).range === 'string') {
    currentRange = (args as { range: RangeKey }).range;
  }
};

app.ontoolresult = (result) => {
  const payload = result?.structuredContent as UsagePayload | undefined;
  if (payload) {
    render(payload);
  }
};

app.onhostcontextchanged = (ctx) => {
  if (ctx.theme) applyTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function main() {
  setupInteractions();
  await app.connect();
  const ctx = app.getHostContext();
  if (ctx?.theme) applyTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);

  if (!hasRendered) {
    void fetchUsage(currentRange, { silent: true });
  }
}

void main();
