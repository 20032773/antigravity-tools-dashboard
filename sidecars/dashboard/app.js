(() => {
const SURFACE =
  document.body?.dataset?.surface ||
  (location.pathname.startsWith('/overview') ? 'sidebar' : 'aux');

function syncThemeScheme() {
  try {
    const probe = document.createElement('span');
    probe.style.cssText = 'position:absolute;visibility:hidden;color:var(--background, #0d1117)';
    document.documentElement.appendChild(probe);
    const c = getComputedStyle(probe).color || '';
    probe.remove();
    const nums = (c.match(/[\d.]+/g) || []).map(Number);
    if (nums.length >= 3) {
      const scale = c.startsWith('color(') ? 1 : 255;
      const [r, g, b] = nums.slice(0, 3).map(v => v / scale);
      const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      const theme = lum < 0.45 ? 'dark' : 'light';
      document.documentElement.dataset.theme = theme;
      document.documentElement.style.colorScheme = theme;
      return;
    }
  } catch {}
  document.documentElement.dataset.theme = 'dark';
  document.documentElement.style.colorScheme = 'dark';
}
syncThemeScheme();
document.documentElement.dataset.uiTheme = 'm3e';
document.documentElement.dataset.m3ePalette = 'blue';
new MutationObserver(() => syncThemeScheme()).observe(document.documentElement, {
  attributes: true,
  attributeFilter: ['style']
});

function resolveGatewayToken() {
  const injected =
    typeof window.__ANTIGRAVITY_SIDECAR_CONFIG__ === 'object' && window.__ANTIGRAVITY_SIDECAR_CONFIG__
      ? window.__ANTIGRAVITY_SIDECAR_CONFIG__.token
      : '';
  if (typeof injected === 'string' && injected) return injected;
  const rawSearch =
    typeof window.__ANTIGRAVITY_SIDECAR_SEARCH__ === 'string' && window.__ANTIGRAVITY_SIDECAR_SEARCH__
      ? window.__ANTIGRAVITY_SIDECAR_SEARCH__
      : window.location.search || '';
  const params = new URLSearchParams(rawSearch.startsWith('?') ? rawSearch : `?${rawSearch}`);
  return params.get('token') || '';
}

const GATEWAY_TOKEN = resolveGatewayToken();
let currentWorkspaceUris = [];

async function initWorkspaceUris() {
  if (typeof window.sidecar?.getWorkspaceUris !== 'function') return;
  try {
    const uris = await Promise.race([
      window.sidecar.getWorkspaceUris(),
      new Promise(resolve => setTimeout(() => resolve([]), 250))
    ]);
    if (Array.isArray(uris)) currentWorkspaceUris = uris;
  } catch {}
}

if (typeof window.sidecar?.onWorkspaceChange === 'function') {
  window.sidecar.onWorkspaceChange(uris => {
    const next = Array.isArray(uris) ? uris : [];
    const changed =
      next.length !== currentWorkspaceUris.length ||
      next.some((u, i) => u !== currentWorkspaceUris[i]);
    currentWorkspaceUris = next;
    if (changed && SURFACE === 'aux' && state.data) {
      void loadDashboard({ force: false });
    }
  });
}

function authUrl(path, extraParams = null) {
  const params = new URLSearchParams();
  if (GATEWAY_TOKEN) params.set('token', GATEWAY_TOKEN);
  if (extraParams) {
    for (const [k, v] of Object.entries(extraParams)) {
      if (v !== undefined && v !== null && v !== '') params.set(k, String(v));
    }
  }
  const qs = params.toString();
  return qs ? `${path}?${qs}` : path;
}

const CURRENCY_SYMBOLS = {
  TWD: 'NT$',
  USD: '$',
  HKD: 'HK$',
  CNY: '¥'
};

const state = {
  data: null,
  liveTask: null,
  loading: true,
  refreshing: false,
  error: '',
  tab: 'overview', // overview | projects | tasks | time | pricing
  timeGranularity: 'daily', // daily | weekly | monthly | yearly
  projectSearch: '',
  projectSort: 'tokens',
  expandedProjects: new Set(),
  projectsInitialized: false,
  taskSearch: '',
  taskProject: 'all',
  taskSort: 'recent',
  expandedTaskCtx: new Set(),
  expandedTaskSub: new Set(),
  taskCardOpen: true,
  taskDetailOpen: false,
  expandedToolIndices: new Set(),
  activeBannerOpen: false,
  ctxBreakdownScopes: new Set(),
  selectedOrchModel: new Map(),
  expandedCtxCats: new Set(),
  bgCardOpen: false,
  envCardOpen: true,
  drawerOpen: false,
  editMode: false,
  lastLiveFingerprint: '',
  cancelingTask: false,
  toast: ''
};

const DEFAULT_LAYOUT_ORDER = {
  mainBlocks: ['bgTasks', 'liveTask', 'env', 'activeBanner', 'tabsArea'],
  kpiCards: ['allTime', 'today', 'thisWeek', 'thisMonth', 'thisYear'],
  overviewSections: ['kpiGrid', 'savingsBar', 'trend', 'projectsModels', 'recentTasks']
};

function normalizeOrder(saved, defaults) {
  const allowed = new Set(defaults);
  const seen = new Set();
  const out = [];
  if (Array.isArray(saved)) {
    for (const id of saved) {
      if (typeof id === 'string' && allowed.has(id) && !seen.has(id)) {
        seen.add(id);
        out.push(id);
      }
    }
  }
  for (const id of defaults) {
    if (!seen.has(id)) out.push(id);
  }
  return out;
}

function getLayoutOrder(data = state.data) {
  const raw = data?.settings?.layoutOrder || {};
  return {
    mainBlocks: normalizeOrder(raw.mainBlocks, DEFAULT_LAYOUT_ORDER.mainBlocks),
    kpiCards: normalizeOrder(raw.kpiCards, DEFAULT_LAYOUT_ORDER.kpiCards),
    overviewSections: normalizeOrder(raw.overviewSections, DEFAULT_LAYOUT_ORDER.overviewSections)
  };
}

function liveTaskFingerprint(lt) {
  if (!lt || !lt.available) return 'none';
  const lastTool = lt.recentTools?.[lt.recentTools.length - 1];
  return JSON.stringify([
    lt.conversationId,
    lt.status,
    lt.percent,
    lt.completedSteps,
    lt.totalSteps,
    lt.toolCallCount,
    lt.focus,
    lt.title,
    lt.backgroundCount,
    lt.activeContext?.currentModelLabel || '',
    lt.activeContext?.usedTokens || 0,
    lastTool?.name || '',
    lastTool?.status || '',
    lastTool?.durationMs || null
  ]);
}

let toastTimer = null;
let autoRefreshTimer = null;
let liveTaskTimer = null;
let liveTickTimer = null;

function fmtElapsedClock(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '0:00';
  const totalSec = Math.floor(ms / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = String(totalSec % 60).padStart(2, '0');
  return `${mins}:${secs}`;
}

function fmtToolDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '--';
  if (ms < 1000) return `${Math.max(0.1, ms / 1000).toFixed(1)}s`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  return fmtElapsedClock(ms);
}

function fmtClockTime(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '--';
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
}

function syncLiveTaskTimers() {
  clearInterval(liveTaskTimer);
  clearInterval(liveTickTimer);
  liveTaskTimer = null;
  liveTickTimer = null;
  if (SURFACE !== 'aux') return;
  const lt = state.liveTask;
  const isRunning = lt?.status === 'running' || lt?.status === 'canceling';
  const pollMs = isRunning ? 1500 : 4000;
  liveTaskTimer = setInterval(() => {
    if (document.visibilityState === 'visible') {
      void loadLiveTask({ silent: true });
    }
  }, pollMs);
  if (isRunning && Number.isFinite(lt?.startedAtMs)) {
    liveTickTimer = setInterval(() => {
      const el = document.getElementById('live-elapsed-text');
      if (el && Number.isFinite(state.liveTask?.startedAtMs)) {
        el.textContent = `用時 ${fmtElapsedClock(Date.now() - state.liveTask.startedAtMs)}`;
      }
    }, 1000);
  }
}

function syncAutoRefreshTimer() {
  clearInterval(autoRefreshTimer);
  autoRefreshTimer = null;
  if (state.data?.settings?.autoRefresh === false) return;
  autoRefreshTimer = setInterval(() => {
    if (document.visibilityState === 'visible' && !state.loading && !state.refreshing) {
      void loadDashboard({ force: true, silent: true });
    }
  }, 20000);
}

function showToast(msg) {
  state.toast = msg;
  render();
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    state.toast = '';
    render();
  }, 2400);
}

function csvEscape(value) {
  const s = String(value ?? '');
  if (/[",\r\n]/.test(s)) return `"${s.replaceAll('"', '""')}"`;
  return s;
}

function triggerDownload(filename, content, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function reportFilename(data, ext) {
  const scopeSlug = data.scope === 'project' && data.scopedProject?.name
    ? data.scopedProject.name.replace(/[^a-zA-Z0-9_-]+/g, '_')
    : 'all-projects';
  const dateStr = (data.meta?.todayKey || new Date().toISOString().slice(0, 10));
  return `antigravity-usage-${scopeSlug}-${dateStr}.${ext}`;
}

function exportJsonReport(data) {
  if (!data) return;
  const payload = {
    exportedAt: new Date().toISOString(),
    scope: data.scope,
    scopedProject: data.scopedProject || null,
    currency: data.settings?.currency || 'TWD',
    fxRates: data.settings?.fxRates || {},
    summary: data.summary,
    projects: data.projects,
    models: data.models,
    tasks: data.tasks,
    timeSeries: data.timeSeries
  };
  triggerDownload(reportFilename(data, 'json'), JSON.stringify(payload, null, 2), 'application/json;charset=utf-8');
  showToast('已匯出 JSON 報表');
}

function exportCsvReport(data) {
  if (!data) return;
  const s = data.settings || {};
  const cur = s.currency || 'TWD';
  const fx = Number(s.fxRates?.[cur]) || 1;
  const localVal = usd => ((Number(usd) || 0) * fx).toFixed(2);
  const usdVal = usd => (Number(usd) || 0).toFixed(4);
  const lines = [];
  const pushRow = cols => lines.push(cols.map(csvEscape).join(','));

  pushRow(['[總覽摘要]', data.scope === 'project' && data.scopedProject ? data.scopedProject.name : '全部專案', `幣別:${cur}`]);
  pushRow(['統計區間', '請求數', '輸入 Token', '快取讀取 Token', '輸出 Token', '共多少 Token', '快取命中率(%)', '預估 USD', `預估 ${cur}`]);
  for (const [label, b] of [
    ['總累計', data.summary.allTime],
    ['今天', data.summary.today],
    ['本週', data.summary.thisWeek],
    ['本月', data.summary.thisMonth],
    ['今年', data.summary.thisYear]
  ]) {
    pushRow([label, b.requests, b.inputTokens, b.cacheReadTokens, b.outputTokens, b.totalTokens, b.cacheHitPercent, usdVal(b.costUsd), localVal(b.costUsd)]);
  }

  lines.push('');
  pushRow(['[專案與模型明細]']);
  pushRow(['專案', '模型', '請求數', '輸入 Token', '快取讀取 Token', '輸出 Token', '共多少 Token', '佔比(%)', '預估 USD', `預估 ${cur}`]);
  for (const p of data.projects || []) {
    for (const m of p.models || []) {
      pushRow([p.name, m.modelLabel, m.requests, m.inputTokens, m.cacheReadTokens, m.outputTokens, m.totalTokens, m.sharePercent, usdVal(m.costUsd), localVal(m.costUsd)]);
    }
    pushRow([`${p.name} (專案合計)`, 'ALL', p.requests, p.inputTokens, p.cacheReadTokens, p.outputTokens, p.totalTokens, 100, usdVal(p.costUsd), localVal(p.costUsd)]);
  }

  lines.push('');
  pushRow(['[工作上下文明細]']);
  pushRow(['工作名稱', '所屬專案', '目前模型', '目前上下文 Token', '上下文上限', '佔比(%)', '峰值上下文', '壓縮次數', '累計 Token (含子代理)', '預估 USD', `預估 ${cur}`]);
  for (const t of data.tasks || []) {
    const ctx = t.context || {};
    const u = t.totalWithSubagents || t.usage || {};
    pushRow([t.title, t.projectName, ctx.currentModelLabel || '', ctx.usedTokens || 0, ctx.maxTokens || '', ctx.usedPercent ?? '', ctx.peakTokens || 0, ctx.compactions || 0, u.totalTokens || 0, usdVal(u.costUsd), localVal(u.costUsd)]);
  }

  const gran = state.timeGranularity || 'daily';
  const granLabel = { daily: '每天', weekly: '每個禮拜', monthly: '每月', yearly: '每年' }[gran] || gran;
  lines.push('');
  pushRow([`[時間統計 - ${granLabel}]`]);
  pushRow(['區間', '請求數', '輸入 Token', '快取讀取 Token', '輸出 Token', '共多少 Token', '預估 USD', `預估 ${cur}`]);
  for (const r of data.timeSeries?.[gran] || []) {
    pushRow([r.label, r.requests, r.inputTokens, r.cacheReadTokens, r.outputTokens, r.totalTokens, usdVal(r.costUsd), localVal(r.costUsd)]);
  }

  triggerDownload(reportFilename(data, 'csv'), '\uFEFF' + lines.join('\r\n'), 'text/csv;charset=utf-8');
  showToast('已匯出 CSV 報表');
}

function esc(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function fmtTokens(n) {
  const v = Number(n) || 0;
  if (v >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
  if (v >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
  if (v >= 1e3) return `${(v / 1e3).toFixed(1)}K`;
  return String(Math.round(v));
}

function fmtExact(n) {
  return Math.round(Number(n) || 0).toLocaleString('en-US');
}

function fmtUsd(usd) {
  const v = Number(usd) || 0;
  if (v === 0) return '$0.00';
  if (v < 0.01) return `$${v.toFixed(4)}`;
  if (v < 10) return `$${v.toFixed(2)}`;
  return `$${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function fmtLocal(usd, settings) {
  const cur = settings?.currency || 'TWD';
  const sym = CURRENCY_SYMBOLS[cur] || '$';
  const rate = Number(settings?.fxRates?.[cur]) || 1;
  const val = (Number(usd) || 0) * rate;
  if (cur === 'USD') return fmtUsd(val);
  if (val === 0) return `${sym}0`;
  if (val < 1) return `${sym}${val.toFixed(2)}`;
  return `${sym}${val.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: val < 100 ? 1 : 0 })}`;
}

function fmtCost(usd, settings) {
  const mode = settings?.displayMode || 'dual';
  const cur = settings?.currency || 'TWD';
  if (cur === 'USD' || mode === 'usd') return fmtUsd(usd);
  if (mode === 'local') return fmtLocal(usd, settings);
  return `${fmtLocal(usd, settings)} (${fmtUsd(usd)})`;
}

function fmtTime(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '--';
  const d = new Date(ms);
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function ctxTone(pct) {
  if (pct == null) return '';
  if (pct >= 80) return 'danger';
  if (pct >= 55) return 'warn';
  return 'ok';
}

function buildWavePath(cycles = 22, wavelength = 28, amp = 4.2, midY = 8) {
  let d = `M 0 ${midY}`;
  const half = wavelength / 2;
  for (let i = 0; i < cycles; i++) {
    const x0 = i * wavelength;
    d += ` Q ${x0 + half / 2} ${midY - amp} ${x0 + half} ${midY}`;
    d += ` Q ${x0 + half + half / 2} ${midY + amp} ${x0 + wavelength} ${midY}`;
  }
  return d;
}

const M3_WAVE_PATH = buildWavePath();

function buildM3eCircularWavePaths(cx, cy, r, amp, lobes, pct) {
  const clamped = Math.min(100, Math.max(0, Number(pct) || 0));
  const start = -Math.PI / 2;
  const full = Math.PI * 2;
  const polar = (ang, rad) => `${(cx + rad * Math.cos(ang)).toFixed(2)} ${(cy + rad * Math.sin(ang)).toFixed(2)}`;

  if (clamped >= 99.5) {
    const pts = [];
    const totalPts = 96;
    for (let i = 0; i < totalPts; i++) {
      const theta = start + (full * i) / totalPts;
      const rr = r + amp * Math.sin(lobes * (theta - start));
      pts.push(`${i === 0 ? 'M' : 'L'} ${polar(theta, rr)}`);
    }
    return { activePath: `${pts.join(' ')} Z`, trackPath: '' };
  }

  if (clamped <= 0) {
    return {
      activePath: '',
      trackPath: `M ${cx} ${cy - r} A ${r} ${r} 0 1 1 ${(cx - 0.01).toFixed(2)} ${cy - r}`
    };
  }

  const sweep = (Math.max(2, clamped) / 100) * full;
  const steps = Math.max(18, Math.round((sweep / full) * 96));
  const activePts = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const theta = start + sweep * t;
    const rr = r + amp * Math.sin(lobes * (theta - start));
    activePts.push(`${i === 0 ? 'M' : 'L'} ${polar(theta, rr)}`);
  }

  const gap = Math.min(0.24, Math.max(0.06, (full - sweep) * 0.25));
  const trStart = start + sweep + gap;
  const trEnd = start + full - gap;
  let trackPath = '';
  const trSpan = trEnd - trStart;
  if (trSpan > 0.1) {
    const largeArc = trSpan > Math.PI ? 1 : 0;
    trackPath = `M ${polar(trStart, r)} A ${r} ${r} 0 ${largeArc} 1 ${polar(trEnd, r)}`;
  }

  return { activePath: activePts.join(' '), trackPath };
}

function renderProgressBar(pct, tone) {
  const clamped = Math.min(100, Math.max(pct ? 4 : 0, pct || 0));
  return `
    <div class="progress-track">
      <div class="progress-fill ${tone}" style="width: ${Math.min(100, Math.max(pct ? 2 : 0, pct || 0))}%"></div>
    </div>
    <div class="m3-wavy-wrap" aria-hidden="true">
      <div class="m3-wavy-active ${tone}" style="width: ${clamped}%">
        <svg class="m3-wavy-svg" viewBox="0 0 600 16" preserveAspectRatio="none">
          <path d="${M3_WAVE_PATH}" fill="none" stroke="currentColor" stroke-width="3.6" stroke-linecap="round"/>
        </svg>
      </div>
      ${clamped < 99 ? '<div class="m3-wavy-rest"></div>' : ''}
    </div>
  `;
}

async function apiPost(path, body = {}) {
  const fetcher = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
  const payload = {
    ...body,
    scope: SURFACE === 'aux' ? 'project' : 'all',
    workspaceUris: currentWorkspaceUris,
    tzOffsetMinutes: new Date().getTimezoneOffset(),
    activeConversationId: window.sidecar?.conversationId || ''
  };
  const headers = { 'Content-Type': 'application/json' };
  if (GATEWAY_TOKEN) headers['X-Sidecar-Token'] = GATEWAY_TOKEN;

  const res = await fetcher(authUrl(path), {
    method: 'POST',
    headers,
    body: JSON.stringify(payload)
  });
  if (!res.ok && path === '/api/dashboard' && [401, 403, 405].includes(res.status)) {
    const getParams = {
      ...payload,
      workspaceUris: JSON.stringify(currentWorkspaceUris)
    };
    const getRes = await fetcher(authUrl(path, getParams), { method: 'GET', headers });
    if (getRes.ok) return getRes.json();
  }
  if (!res.ok) {
    const txt = await res.text();
    throw new Error(txt || `HTTP ${res.status}`);
  }
  return res.json();
}

async function loadLiveTask({ silent = false } = {}) {
  if (SURFACE !== 'aux') return;
  try {
    const prevStatus = state.liveTask?.status;
    const wasRunning = prevStatus === 'running' || prevStatus === 'canceling';
    const lt = await apiPost('/api/task-progress', {});
    const nextFp = liveTaskFingerprint(lt);
    const changed = nextFp !== state.lastLiveFingerprint;
    state.liveTask = lt;
    state.lastLiveFingerprint = nextFp;
    if (lt?.activeContext && state.data) {
      if (state.data.activeTask && (!lt.conversationId || state.data.activeTask.id === lt.conversationId)) {
        state.data.activeTask.context = lt.activeContext;
      } else if (!state.loading && !state.refreshing) {
        void loadDashboard({ force: false, silent: true });
      }
    }
    syncLiveTaskTimers();
    if (wasRunning && lt?.status === 'complete' && !state.loading && !state.refreshing) {
      void loadDashboard({ force: false, silent: true });
    }
    if (state.editMode) return;
    if (!silent || (changed && (document.getElementById('live-task-slot') || document.getElementById('bg-task-slot')))) {
      render();
    }
  } catch {}
}

async function cancelRunningTask() {
  const cid = state.liveTask?.conversationId || window.sidecar?.conversationId || '';
  if (!cid || state.cancelingTask) return;
  state.cancelingTask = true;
  render();
  try {
    const res = await apiPost('/api/cancel-task', { conversationId: cid });
    if (res?.ok) {
      showToast('已送出暫停 / 停止指令');
      setTimeout(() => void loadLiveTask({ silent: false }), 600);
    } else {
      showToast(`暫停未成功: ${res?.error || '未知原因'}`);
    }
  } catch (err) {
    showToast(`暫停失敗: ${err.message}`);
  } finally {
    state.cancelingTask = false;
    render();
  }
}

async function loadDashboard({ force = false, silent = false } = {}) {
  if (!silent) {
    if (state.data) state.refreshing = true;
    else state.loading = true;
    state.error = '';
    render();
  }
  try {
    const [data, liveTask] = await Promise.all([
      apiPost('/api/dashboard', { force }),
      SURFACE === 'aux' ? apiPost('/api/task-progress', {}).catch(() => null) : Promise.resolve(null)
    ]);
    state.data = data;
    if (liveTask) {
      state.liveTask = liveTask;
      state.lastLiveFingerprint = liveTaskFingerprint(liveTask);
    }
    if (!state.projectsInitialized && Array.isArray(data.projects)) {
      state.projectsInitialized = true;
      for (const p of data.projects.slice(0, 3)) {
        state.expandedProjects.add(p.projectId);
      }
    }
    syncAutoRefreshTimer();
    syncLiveTaskTimers();
  } catch (err) {
    if (!silent) state.error = err?.message || '載入失敗';
  } finally {
    state.loading = false;
    state.refreshing = false;
    if (!silent || !state.editMode) render();
  }
}

async function updateSettings(patch, toastMsg = '設定已儲存') {
  try {
    state.data = await apiPost('/api/settings', patch);
    syncAutoRefreshTimer();
    showToast(toastMsg);
  } catch (err) {
    showToast(`儲存失敗: ${err.message}`);
  }
}

async function refreshFx() {
  try {
    state.data = await apiPost('/api/refresh-fx', {});
    showToast('已更新即時匯率');
  } catch (err) {
    showToast(`更新匯率失敗: ${err.message}`);
  }
}

function renderExpandBtn(attr, isOpen, title = '展開或收合') {
  return `<button type="button" class="card-expand-btn" ${attr} title="${esc(title)}" aria-expanded="${isOpen ? 'true' : 'false'}">${isOpen ? '▾' : '▸'}</button>`;
}

function renderLiveTaskCard(lt) {
  if (SURFACE !== 'aux') return '';
  if (!lt || !lt.available) {
    return `
      <div class="live-task-card" id="live-task-slot">
        <div class="card-collapse-head">
          <div class="card-header-left">
            <span class="card-title-text">任務進度</span>
          </div>
          <div class="card-header-right">
            <span class="small muted">尚未偵測到進行中的對話</span>
          </div>
        </div>
      </div>
    `;
  }

  const isRunning = lt.status === 'running';
  const isCanceling = lt.status === 'canceling';
  const pct = Number.isFinite(lt.percent) ? lt.percent : 0;
  const r = 17;
  const circ = 2 * Math.PI * r;
  const offset = circ * (1 - Math.min(100, Math.max(0, pct)) / 100);
  const ringClass = isCanceling ? 'canceling' : isRunning ? 'running' : '';
  const statusWord = isCanceling ? '暫停中...' : isRunning ? (lt.focus || '執行中') : '已完成';
  const stepSummary = lt.totalSteps > 0 ? `${lt.completedSteps}/${lt.totalSteps}` : (isRunning ? '進行中' : '就緒');
  const elapsedNow = (isRunning || isCanceling) && Number.isFinite(lt.startedAtMs)
    ? Date.now() - lt.startedAtMs
    : lt.elapsedMs;

  const displayedTools = state.taskDetailOpen
    ? (lt.allTools?.length ? lt.allTools : lt.recentTools || [])
    : (lt.recentTools || []);
  const totalTools = lt.allTools?.length || lt.toolCallCount || 0;

  return `
    <div class="live-task-card" id="live-task-slot">
      <div class="card-collapse-head">
        <div class="card-header-left">
          <span class="card-title-text">任務進度</span>
          <span class="badge">${esc(stepSummary)}</span>
          ${!(isRunning || isCanceling) ? '<span class="badge badge-ok">已完成</span>' : ''}
        </div>
        <div class="card-header-right">
          ${isRunning || isCanceling ? `
            <button type="button" class="btn btn-xs btn-stop" id="btn-stop-task" ${state.cancelingTask || isCanceling ? 'disabled' : ''}>
              ${state.cancelingTask || isCanceling ? '暫停中...' : '暫停'}
            </button>
          ` : ''}
          ${renderExpandBtn('id="toggle-task-card"', state.taskCardOpen, '展開或收合任務進度')}
        </div>
      </div>

      <div class="ring-row">
        <div class="progress-ring-box">
          <svg class="ring-classic" viewBox="0 0 44 44">
            <circle class="progress-ring-bg" cx="22" cy="22" r="${r}" />
            <circle class="progress-ring-fg ${ringClass}" cx="22" cy="22" r="${r}"
              stroke-dasharray="${circ.toFixed(2)}"
              stroke-dashoffset="${offset.toFixed(2)}" />
          </svg>
          ${(() => {
            const m3Ring = buildM3eCircularWavePaths(22, 22, 17, 1.55, 8, pct);
            return `
              <svg class="ring-m3e" viewBox="0 0 44 44" aria-hidden="true">
                <g class="${isRunning || isCanceling ? 'm3e-ring-spin' : ''}">
                  ${m3Ring.trackPath ? `<path class="m3e-ring-track" d="${m3Ring.trackPath}" />` : ''}
                  ${m3Ring.activePath ? `<path class="m3e-ring-wave ${ringClass}" d="${m3Ring.activePath}" />` : ''}
                </g>
              </svg>
            `;
          })()}
          <div class="progress-ring-pct" title="${lt.isEstimated ? '依工具完成進度即時估算' : '依步驟進度計算'}">${pct}%</div>
        </div>
        <div class="ring-status-col">
          <div class="ring-status-title">${esc(statusWord)}</div>
          ${lt.title ? `<div class="ring-status-sub">${esc(lt.title)}</div>` : ''}
        </div>
      </div>

      ${state.taskCardOpen ? `
        ${lt.steps?.length ? `
          <div class="step-checklist">
            ${lt.steps.map(st => {
              const icon = st.status === 'complete' ? '✓' : st.status === 'running' ? '●' : st.status === 'failed' ? '!' : '';
              return `
                <div class="step-item ${esc(st.status)}">
                  <span class="step-icon">${icon}</span>
                  <span>${esc(st.title)}</span>
                </div>
              `;
            }).join('')}
          </div>
        ` : ''}

        ${displayedTools.length ? `
          <div class="tool-timeline ${state.taskDetailOpen ? 'expanded-scroll' : ''}">
            ${displayedTools.map((tool, idx) => {
              const toolKey = `${idx}:${tool.name}:${tool.startedAtMs || ''}`;
              const rowOpen = state.expandedToolIndices.has(toolKey);
              return `
                <div>
                  <button type="button" class="tool-row-btn" data-tool-idx="${esc(toolKey)}" title="點擊展開或收合詳細參數">
                    <span class="tool-dot ${tool.status === 'running' ? 'running' : ''}"></span>
                    <span class="tool-label">${esc(tool.label)}</span>
                    <span class="tool-dur">${tool.status === 'running' ? '執行中' : fmtToolDuration(tool.durationMs)}</span>
                    <span class="tool-chevron">${rowOpen ? '▾' : '▸'}</span>
                  </button>
                  ${rowOpen ? `
                    <div class="tool-detail-box">
                      <div><strong>${esc(tool.name)}</strong> | 開始 ${fmtClockTime(tool.startedAtMs)} | 結束 ${tool.status === 'running' ? '進行中' : fmtClockTime(tool.completedAtMs)}</div>
                      ${tool.detail ? `<div class="tool-detail-cmd">${esc(tool.detail)}</div>` : '<div class="muted">無額外參數明細</div>'}
                    </div>
                  ` : ''}
                </div>
              `;
            }).join('')}
          </div>
        ` : ''}

        <div class="live-task-foot">
          <div class="toolbar-group">
            <span>工具調用 ${lt.toolCallCount || 0}</span>
            ${totalTools > 0 ? `
              <button type="button" class="btn btn-xs" id="toggle-task-detail">
                ${state.taskDetailOpen ? '收合工具明細 ▴' : `展開工具明細 (${totalTools}) ▾`}
              </button>
            ` : ''}
          </div>
          <span id="live-elapsed-text">用時 ${fmtElapsedClock(elapsedNow)}</span>
        </div>
      ` : ''}
    </div>
  `;
}

function renderBackgroundTasksCard(lt) {
  if (SURFACE !== 'aux') return '';
  const items = Array.isArray(lt?.backgroundTasks) ? lt.backgroundTasks : [];
  const count = lt?.backgroundCount ?? items.length;
  return `
    <div class="bg-task-card" id="bg-task-slot">
      <div class="card-collapse-head">
        <div class="card-header-left">
          <span class="card-title-text">背景任務</span>
          <span class="badge ${count > 0 ? 'badge-accent' : ''}">${count}</span>
          <span class="small muted">${count > 0 ? '執行中' : '無背景項目'}</span>
        </div>
        <div class="card-header-right">
          ${renderExpandBtn('id="toggle-bg-card"', state.bgCardOpen, '展開或收合背景任務')}
        </div>
      </div>
      ${state.bgCardOpen ? `
        <div class="bg-task-list">
          ${items.length ? items.map(item => `
            <div class="bg-task-item">
              <div class="bg-task-left">
                <span class="bg-task-dot"></span>
                <span class="badge">${esc(item.kind || '背景任務')}</span>
                <span class="bg-task-title" title="${esc(item.title)}">${esc(item.title)}</span>
              </div>
              <span class="tool-dur">${fmtToolDuration(item.durationMs)}</span>
            </div>
          `).join('') : '<div class="small muted">目前沒有正在執行的背景任務或子代理</div>'}
        </div>
      ` : ''}
    </div>
  `;
}

function renderEnvCard(data) {
  if (SURFACE !== 'aux') return '';
  const p = data.scopedProject || { name: '未分類專案', path: '' };
  const folderName = p.path ? p.path.split(/[\\/]/).filter(Boolean).pop() || p.name : p.name;

  return `
    <div class="env-card">
      <div class="card-collapse-head">
        <div class="card-header-left">
          <span class="card-title-text">環境</span>
        </div>
        <div class="card-header-right">
          <button type="button" class="btn btn-xs" id="btn-env-settings" title="前往單價與環境設定">設定</button>
          ${renderExpandBtn('id="toggle-env-card"', state.envCardOpen, '展開或收合環境資訊')}
        </div>
      </div>
      ${state.envCardOpen ? `
        <div class="env-row">
          <div class="env-info">
            <span class="badge">工作區</span>
            <strong>${esc(p.name)}</strong>
          </div>
          <span class="small muted">${data.meta?.convCount || 0} 個對話</span>
        </div>
        ${p.path ? `
          <div class="env-row">
            <div class="env-info">
              <span class="badge">目錄</span>
              <strong>${esc(folderName)}</strong>
              <span class="env-path mono" title="${esc(p.path)}">${esc(p.path)}</span>
            </div>
            <button type="button" class="btn btn-xs" id="btn-copy-env-path">複製路徑</button>
          </div>
        ` : ''}
      ` : ''}
    </div>
  `;
}

function renderQuickSwitches(data) {
  const s = data.settings;
  const autoOn = s.autoRefresh !== false;
  const subOn = s.includeSubagents !== false;
  const promoOn = s.useHistoricalPromoPricing !== false;

  return `
    <div class="switch-bar">
      <span class="switch-bar-label">快速開關</span>
      <button class="toggle-pill ${autoOn ? 'on' : ''}" id="toggle-auto-refresh" type="button">
        <span class="toggle-dot"></span>自動同步 (20s): ${autoOn ? '開' : '關'}
      </button>
      <button class="toggle-pill ${subOn ? 'on' : ''}" id="toggle-subagents" type="button">
        <span class="toggle-dot"></span>工作併計子代理: ${subOn ? '開' : '關'}
      </button>
      <button class="toggle-pill ${promoOn ? 'on' : ''}" id="toggle-promo" type="button">
        <span class="toggle-dot"></span>12/1 前優惠價: ${promoOn ? '開' : '關'}
      </button>
    </div>
  `;
}

function buildCombinedOrchContext(modelContexts = []) {
  if (!modelContexts.length) {
    return { targetName: '全部 (合計)', usedTokens: 0, maxTokens: null, usedPercent: null, categories: [] };
  }
  let totalUsed = 0;
  let totalMax = 0;
  let hasMax = false;
  const catMap = new Map();

  for (const mc of modelContexts) {
    totalUsed += Number(mc.usedTokens) || 0;
    if (mc.maxTokens > 0) {
      totalMax += mc.maxTokens;
      hasMax = true;
    }
    for (const c of mc.categories || []) {
      const catKey = c.key || c.label;
      let entry = catMap.get(catKey);
      if (!entry) {
        entry = {
          key: catKey,
          label: c.label,
          color: c.color || 'slate',
          tokens: 0,
          isFree: Boolean(c.isFree),
          childMap: new Map(),
          maxChildrenCount: 0
        };
        catMap.set(catKey, entry);
      }
      entry.tokens += Number(c.tokens) || 0;
      entry.maxChildrenCount = Math.max(entry.maxChildrenCount, Number(c.childrenCount) || 0);
      for (const ch of c.children || []) {
        const chLabel = String(ch.label || '');
        entry.childMap.set(chLabel, (entry.childMap.get(chLabel) || 0) + (Number(ch.tokens) || 0));
      }
    }
  }

  const maxTokens = hasMax ? totalMax : null;
  const usedPercent = maxTokens ? Number(((totalUsed / maxTokens) * 100).toFixed(1)) : null;
  const categories = [...catMap.values()].map(entry => {
    const mergedChildren = [...entry.childMap.entries()]
      .map(([label, tokens]) => ({ label, tokens }))
      .sort((a, b) => b.tokens - a.tokens);
    return {
      key: entry.key,
      label: entry.label,
      color: entry.color,
      tokens: entry.tokens,
      percent: maxTokens ? Number(((entry.tokens / maxTokens) * 100).toFixed(1)) : null,
      isFree: entry.isFree,
      childrenCount: Math.max(mergedChildren.length, entry.maxChildrenCount),
      children: mergedChildren.slice(0, 40)
    };
  });

  return {
    targetName: `全部 (${modelContexts.length} 模型合計)`,
    usedTokens: totalUsed,
    maxTokens,
    usedPercent,
    categories
  };
}

function renderContextDetailPanel(scopeKey, ctx = {}, taskModels = [], s) {
  const modelContexts = Array.isArray(ctx.modelContexts) ? ctx.modelContexts : [];
  const defaultMc = modelContexts.find(mc => mc.isCurrent) || modelContexts[0] || null;
  const fallbackKey = defaultMc ? (defaultMc.key || `${defaultMc.modelName}:${defaultMc.role || ''}`) : '__all__';
  const storedKey = state.selectedOrchModel.get(scopeKey);
  const selectedKey = storedKey === '__all__' || modelContexts.some(mc => (mc.key || `${mc.modelName}:${mc.role || ''}`) === storedKey)
    ? storedKey
    : fallbackKey;
  const roleLabel = role => (role === 'planner' ? '規劃' : role === 'execution' ? '執行' : '');

  let viewUsed = ctx.usedTokens || 0;
  let viewMax = ctx.maxTokens || null;
  let viewPct = ctx.usedPercent;
  let viewCats = Array.isArray(ctx.categories) ? ctx.categories : [];
  let targetLabel = ctx.currentModelLabel || '目前模型';

  if (selectedKey === '__all__' && modelContexts.length > 0) {
    const combined = buildCombinedOrchContext(modelContexts);
    viewUsed = combined.usedTokens;
    viewMax = combined.maxTokens;
    viewPct = combined.usedPercent;
    viewCats = combined.categories;
    targetLabel = combined.targetName;
  } else if (modelContexts.length > 0) {
    const matched = modelContexts.find(mc => (mc.key || `${mc.modelName}:${mc.role || ''}`) === selectedKey) || defaultMc;
    if (matched) {
      viewUsed = matched.usedTokens || 0;
      viewMax = matched.maxTokens || null;
      viewPct = matched.usedPercent;
      if (Array.isArray(matched.categories) && matched.categories.length) {
        viewCats = matched.categories;
      }
      const rTxt = roleLabel(matched.role);
      targetLabel = `${rTxt ? `${rTxt} ` : ''}${matched.shortName || matched.modelName}`;
    }
  }

  const isBdOpen = state.ctxBreakdownScopes.has(scopeKey);
  const nonFree = viewCats.filter(c => !c.isFree).sort((a, b) => (b.tokens || 0) - (a.tokens || 0));
  const freeCat = viewCats.find(c => c.isFree);
  const expandableCats = nonFree.filter(c => (c.childrenCount || c.children?.length || 0) > 0);
  const totalForBar = viewMax || nonFree.reduce((acc, c) => acc + (c.tokens || 0), 0) || 1;

  const renderCatChildren = cat => {
    const kids = Array.isArray(cat.children) ? cat.children : [];
    if (!kids.length) return '';
    const hiddenCount = Math.max(0, (cat.childrenCount || kids.length) - kids.length);
    return `
      <div class="ctx-bd-children">
        ${kids.map(ch => `
          <div class="ctx-bd-child-row">
            <span class="ctx-bd-child-name mono" title="${esc(ch.label)}">${esc(ch.label)}</span>
            <span>${fmtExact(ch.tokens)}</span>
          </div>
        `).join('')}
        ${hiddenCount > 0 ? `<div class="small muted">僅列出前 ${kids.length} 項，尚有 ${hiddenCount} 項未列出</div>` : ''}
      </div>
    `;
  };

  return `
    <div class="active-detail-panel">
      ${modelContexts.length ? `
        <div class="orch-box">
          <div class="orch-title">${ctx.hasOrchestrator ? 'Orchestrator 上下文 (點選模型或「全部」切換構成分析)' : '模型上下文明細'}</div>
          ${modelContexts.length > 1 ? `
            <div class="orch-selector-row">
              <button type="button" class="orch-pill ${selectedKey === '__all__' ? 'active' : ''}" data-orch-scope="${esc(scopeKey)}" data-orch-key="__all__">全部 (合計)</button>
              ${modelContexts.map(mc => {
                const mcKey = mc.key || `${mc.modelName}:${mc.role || ''}`;
                const rText = roleLabel(mc.role);
                return `
                  <button type="button" class="orch-pill ${selectedKey === mcKey ? 'active' : ''}" data-orch-scope="${esc(scopeKey)}" data-orch-key="${esc(mcKey)}">
                    ${rText ? `[${rText}] ` : ''}${esc(mc.shortName || mc.modelName)}${mc.isCurrent ? ' (目前)' : ''}
                  </button>
                `;
              }).join('')}
            </div>
          ` : ''}
          <div class="orch-list">
            ${modelContexts.map(mc => {
              const mcKey = mc.key || `${mc.modelName}:${mc.role || ''}`;
              const mcPct = mc.usedPercent;
              const fillCls = mcPct >= 92 ? 'danger' : mcPct >= 75 ? 'warn' : '';
              const widthPct = mcPct == null ? 0 : Math.min(100, Math.max(0, mcPct));
              const rText = roleLabel(mc.role);
              const isSelected = selectedKey === mcKey;
              return `
                <button type="button" class="orch-row-btn ${isSelected ? 'selected' : ''}" data-orch-scope="${esc(scopeKey)}" data-orch-key="${esc(mcKey)}" title="點擊查看此模型的上下文背景構成">
                  <div class="orch-row-head">
                    <div class="orch-left">
                      <span class="orch-dot ${mc.isCurrent ? 'current' : ''}"></span>
                      ${rText ? `<span class="orch-role">${rText}</span>` : ''}
                      <strong>${esc(mc.shortName || mc.modelName)}</strong>
                      ${mc.isCurrent ? '<span class="badge badge-accent">目前</span>' : ''}
                    </div>
                    <span class="orch-pct">${mcPct != null ? `${mcPct.toFixed(1)}%` : '--'}</span>
                  </div>
                  <div class="orch-bar-row">
                    <div class="orch-bar-track">
                      <div class="orch-bar-fill ${fillCls}" style="width: ${widthPct}%"></div>
                    </div>
                    <span class="orch-nums">${fmtTokens(mc.usedTokens)}${mc.maxTokens ? ` / ${fmtTokens(mc.maxTokens)}` : ''}</span>
                  </div>
                </button>
              `;
            }).join('')}
          </div>
        </div>
      ` : ''}

      ${viewCats.length ? `
        <div class="card-collapse-head">
          <div class="card-header-left">
            <span class="small muted">背景資訊構成 (${esc(targetLabel)})</span>
          </div>
          <div class="card-header-right">
            ${renderExpandBtn(`data-toggle-bd="${esc(scopeKey)}"`, isBdOpen, '展開或收合背景資訊構成')}
          </div>
        </div>
      ` : ''}

      ${isBdOpen && viewCats.length ? `
        <div class="ctx-breakdown-box">
          <div class="ctx-bd-head">
            <span class="ctx-bd-title">背景資訊 | ${esc(targetLabel)} | 已使用 ${viewPct != null ? `${viewPct}%` : '--'}</span>
            <span class="ctx-bd-sub">${fmtTokens(viewUsed)}${viewMax ? ` / ${fmtTokens(viewMax)}` : ''}</span>
          </div>
          <div class="ctx-stacked-bar">
            ${nonFree.map(c => {
              const w = Math.max(0.6, ((c.tokens || 0) / totalForBar) * 100);
              return `<div class="ctx-stacked-seg ctx-color-${esc(c.color || 'slate')}" style="width: ${w.toFixed(2)}%" title="${esc(c.label)}: ${fmtTokens(c.tokens)} (${c.percent ?? 0}%)"></div>`;
            }).join('')}
          </div>
          <div class="ctx-bd-rows">
            ${nonFree.map(c => {
              const catKey = c.key || c.label;
              const fullCatKey = `${scopeKey}:${catKey}`;
              const hasKids = (c.children?.length || 0) > 0;
              const isOpen = hasKids && state.expandedCtxCats.has(fullCatKey);
              return `
                <div>
                  ${hasKids ? `
                    <button type="button" class="ctx-bd-row-btn" data-ctx-cat="${esc(fullCatKey)}" title="點擊展開或收合詳細項目">
                      <span class="ctx-bd-left">
                        <span class="ctx-bd-swatch ctx-color-${esc(c.color || 'slate')}"></span>
                        <span class="ctx-bd-label expandable">${esc(c.label)}</span>
                      </span>
                      <span class="ctx-bd-vals">
                        <span>${fmtTokens(c.tokens)}</span>
                        <span class="ctx-bd-pct">${c.percent != null ? `${c.percent}%` : '--'}</span>
                      </span>
                    </button>
                  ` : `
                    <div class="ctx-bd-row">
                      <span class="ctx-bd-left">
                        <span class="ctx-bd-swatch ctx-color-${esc(c.color || 'slate')}"></span>
                        <span class="ctx-bd-label">${esc(c.label)}</span>
                      </span>
                      <span class="ctx-bd-vals">
                        <span>${fmtTokens(c.tokens)}</span>
                        <span class="ctx-bd-pct">${c.percent != null ? `${c.percent}%` : '--'}</span>
                      </span>
                    </div>
                  `}
                  ${isOpen ? renderCatChildren(c) : ''}
                </div>
              `;
            }).join('')}
            ${freeCat ? `
              <div class="ctx-bd-sep"></div>
              <div class="ctx-bd-row">
                <span class="ctx-bd-left">
                  <span class="ctx-bd-swatch ctx-color-free"></span>
                  <span class="ctx-bd-label">${esc(freeCat.label)}</span>
                </span>
                <span class="ctx-bd-vals">
                  <span>${fmtTokens(freeCat.tokens)}</span>
                  <span class="ctx-bd-pct">${freeCat.percent != null ? `${freeCat.percent}%` : '--'}</span>
                </span>
              </div>
            ` : ''}
            ${expandableCats.length ? `
              <div class="ctx-bd-sep"></div>
              ${expandableCats.map(c => {
                const catKey = c.key || c.label;
                const fullCatKey = `${scopeKey}:${catKey}`;
                const isOpen = state.expandedCtxCats.has(fullCatKey);
                const count = c.childrenCount || c.children?.length || 0;
                return `
                  <button type="button" class="ctx-bd-row-btn" data-ctx-cat="${esc(fullCatKey)}">
                    <span class="ctx-bd-left">
                      <span>${isOpen ? '▾' : '▸'}</span>
                      <span class="ctx-bd-label">${esc(c.label)}</span>
                    </span>
                    <span class="ctx-bd-vals muted">${count}</span>
                  </button>
                `;
              }).join('')}
            ` : ''}
          </div>
        </div>
      ` : ''}

      ${taskModels.length ? `
        <div class="detail-chip-row">
          ${taskModels.map(m => `
            <span class="badge">${esc(m.modelLabel)}: ${fmtExact(m.requests)} 次 | ${fmtTokens(m.totalTokens)} | ${fmtCost(m.costUsd, s)}</span>
          `).join('')}
        </div>
      ` : ''}
    </div>
  `;
}

function renderActiveBanner(data) {
  const t = data.activeTask;
  if (!t) return '';
  const ctx = t.context || {};
  const pct = ctx.usedPercent;
  const tone = ctxTone(pct);
  const s = data.settings;
  const usedLabel = ctx.maxTokens
    ? `${fmtTokens(ctx.usedTokens)} / ${fmtTokens(ctx.maxTokens)} (${pct}%)`
    : `${fmtTokens(ctx.usedTokens)} Token`;
  const taskModels = Array.isArray(t.models) ? t.models : [];

  return `
    <div class="active-banner">
      <div class="card-collapse-head">
        <div class="card-header-left">
          <span class="badge badge-accent">目前工作</span>
          <strong style="font-size:13px">${esc(t.title)}</strong>
          <span class="badge">${esc(t.projectName)}</span>
          ${ctx.currentModelLabel ? `<span class="badge">${esc(ctx.currentModelLabel)}</span>` : ''}
        </div>
        <div class="card-header-right">
          ${renderExpandBtn('id="toggle-active-detail"', state.activeBannerOpen, '展開或收合目前工作詳細')}
        </div>
      </div>
      <div class="ctx-meta-row">
        <span>上下文視窗: <strong>${usedLabel}</strong> | 峰值 ${fmtTokens(ctx.peakTokens)} | 壓縮 ${ctx.compactions || 0} 次</span>
        <span>本工作累計: <strong>${fmtTokens(t.usage?.totalTokens)}</strong> (${fmtCost(t.usage?.costUsd, s)})</span>
      </div>
      ${renderProgressBar(pct, tone)}
      ${state.activeBannerOpen ? renderContextDetailPanel('active', ctx, taskModels, s) : ''}
    </div>
  `;
}

function renderControlDrawer(data) {
  const s = data.settings;
  const isM3e = (s.uiTheme || 'm3e') === 'm3e';
  const activePalette = s.m3ePalette || 'blue';
  const autoOn = s.autoRefresh !== false;
  const subOn = s.includeSubagents !== false;
  const promoOn = s.useHistoricalPromoPricing !== false;

  return `
    <div class="control-drawer">
      <div class="drawer-section">
        <div class="drawer-section-label">外觀與金額格式</div>
        <div class="drawer-row">
          ${isM3e ? `
            <div class="palette-dots" title="切換 M3E 主色系">
              <button type="button" class="palette-dot ${activePalette === 'blue' ? 'active' : ''}" data-palette="blue" title="海藍"></button>
              <button type="button" class="palette-dot ${activePalette === 'green' ? 'active' : ''}" data-palette="green" title="森綠"></button>
              <button type="button" class="palette-dot ${activePalette === 'violet' ? 'active' : ''}" data-palette="violet" title="紫羅蘭"></button>
            </div>
          ` : ''}
          <select class="select" id="quick-theme" title="切換介面主題">
            <option value="m3e" ${isM3e ? 'selected' : ''}>主題: Google M3E</option>
            <option value="default" ${!isM3e ? 'selected' : ''}>主題: 簡約預設</option>
          </select>
          <select class="select" id="quick-mode" title="切換金額顯示格式">
            <option value="dual" ${s.displayMode === 'dual' ? 'selected' : ''}>雙幣 (${esc(s.currency)} + USD)</option>
            <option value="local" ${s.displayMode === 'local' ? 'selected' : ''}>僅 ${esc(s.currency)}</option>
            <option value="usd" ${s.displayMode === 'usd' ? 'selected' : ''}>僅 USD</option>
          </select>
        </div>
      </div>

      <div class="drawer-section">
        <div class="drawer-section-label">卡片展開與排版</div>
        <div class="drawer-row">
          <button class="btn" id="btn-expand-all-cards" title="一次展開儀表板所有卡片與詳細內容">全部卡片展開</button>
          <button class="btn" id="btn-collapse-all-cards" title="一次收合儀表板所有卡片">全部卡片收合</button>
          <button class="btn" id="btn-reset-layout" title="將卡片順序恢復為預設排版">還原預設排版</button>
        </div>
      </div>

      <div class="drawer-section">
        <div class="drawer-section-label">報表匯出與換機遷移</div>
        <div class="drawer-row">
          <button class="btn" id="btn-export-csv" title="匯出 Excel 可直接開啟的 CSV 報表">匯出 CSV</button>
          <button class="btn" id="btn-export-json" title="匯出完整 JSON 資料">匯出 JSON</button>
          <button class="btn btn-primary" id="btn-export-backup" title="匯出完整設定與對話紀錄供新電腦還原合併">匯出遷移備份</button>
          <button class="btn" id="btn-import-backup" title="匯入舊電腦遷移備份並與本機紀錄自動合併">匯入遷移備份</button>
          <input type="file" id="input-import-backup" accept=".json,application/json" style="display:none" />
          ${data.meta?.importedConvCount > 0 ? `<span class="badge badge-accent">已合併舊機紀錄 ${data.meta.importedConvCount} 筆</span>` : ''}
        </div>
      </div>

      <div class="drawer-section">
        <div class="drawer-section-label">快速開關</div>
        <div class="drawer-row">
          <button class="toggle-pill ${autoOn ? 'on' : ''}" id="toggle-auto-refresh" type="button">
            <span class="toggle-dot"></span>自動同步 (20s): ${autoOn ? '開' : '關'}
          </button>
          <button class="toggle-pill ${subOn ? 'on' : ''}" id="toggle-subagents" type="button">
            <span class="toggle-dot"></span>工作併計子代理: ${subOn ? '開' : '關'}
          </button>
          <button class="toggle-pill ${promoOn ? 'on' : ''}" id="toggle-promo" type="button">
            <span class="toggle-dot"></span>12/1 前優惠價: ${promoOn ? '開' : '關'}
          </button>
        </div>
      </div>
    </div>
  `;
}

function wrapEditableBlock(group, id, title, contentHtml, idx = 0, total = 0) {
  if (!contentHtml) return '';
  if (!state.editMode) return contentHtml;
  return `
    <div class="draggable-block editing" draggable="true" data-drag-group="${esc(group)}" data-drag-id="${esc(id)}">
      <div class="drag-toolbar">
        <span class="drag-handle" title="拖曳調整位置">⋮⋮ ${esc(title)}</span>
        <div class="drag-actions">
          <button type="button" class="btn btn-xs" data-move-group="${esc(group)}" data-move-id="${esc(id)}" data-move-dir="-1" ${idx === 0 ? 'disabled' : ''}>↑</button>
          <button type="button" class="btn btn-xs" data-move-group="${esc(group)}" data-move-id="${esc(id)}" data-move-dir="1" ${idx >= total - 1 ? 'disabled' : ''}>↓</button>
        </div>
      </div>
      ${contentHtml}
    </div>
  `;
}

function renderOverview(data) {
  const s = data.settings;
  const sum = data.summary;
  const isProjectScope = data.scope === 'project';
  const totalTitle = isProjectScope ? '本專案總累計 (共多少 Token)' : '歷史總累計 (共多少 Token)';
  const totalSub = isProjectScope
    ? `本專案 ${data.meta.convCount} 個對話`
    : `全部 ${data.meta.dbCount} 個對話紀錄`;
  const layoutOrder = getLayoutOrder(data);

  const cardByKey = new Map([
    ['allTime', { key: 'allTime', title: totalTitle, sub: totalSub, hero: true, b: sum.allTime }],
    ['today', { key: 'today', title: '今天 (Today)', sub: data.meta.todayKey, b: sum.today }],
    ['thisWeek', { key: 'thisWeek', title: '本週 (This Week)', sub: data.meta.weekLabel, b: sum.thisWeek }],
    ['thisMonth', { key: 'thisMonth', title: '本月 (This Month)', sub: data.meta.monthKey, b: sum.thisMonth }],
    ['thisYear', { key: 'thisYear', title: '今年 (This Year)', sub: `${data.meta.yearKey} 年`, b: sum.thisYear }]
  ]);
  const cards = layoutOrder.kpiCards.map(k => cardByKey.get(k)).filter(Boolean);

  const topProjects = data.projects.slice(0, SURFACE === 'sidebar' ? 8 : 6);
  const topModels = data.models.slice(0, SURFACE === 'sidebar' ? 12 : 8);
  const recentDays = (data.timeSeries?.daily || []).slice(0, 28).reverse();
  const maxDayTokens = Math.max(1, ...recentDays.map(r => r.totalTokens));
  const recentTasks = data.tasks.slice(0, 6);

  const trendHtml = SURFACE === 'sidebar' && recentDays.length ? `
    <div class="section-card">
      <div class="section-head">
        <h3 class="section-title">近期每日 Token 趨勢 (最近 ${recentDays.length} 個活躍日)</h3>
        <button class="btn btn-xs" data-go-tab="time">切換 每天 / 每週 / 每月 / 每年</button>
      </div>
      <div class="bar-chart">
        ${recentDays.map(r => {
          const h = Math.max(3, Math.round((r.totalTokens / maxDayTokens) * 100));
          return `
            <div class="bar-col" title="${esc(r.label)}: ${fmtExact(r.totalTokens)} Token (${fmtCost(r.costUsd, s)})">
              <div class="bar-fill" style="height: ${h}%"></div>
              <div class="bar-label mono">${esc(r.key.slice(5))}</div>
            </div>
          `;
        }).join('')}
      </div>
    </div>
  ` : '';

  const projectsCard = `
    <div class="section-card">
      <div class="section-head">
        <h3 class="section-title">各專案用量排行</h3>
        <button class="btn btn-xs" data-go-tab="projects">查看全部專案與模型明細</button>
      </div>
      ${topProjects.length ? `
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>專案名稱</th>
                <th class="num">工作數</th>
                <th class="num">使用模型數</th>
                <th class="num">共多少 Token</th>
                <th class="num">預估金額</th>
              </tr>
            </thead>
            <tbody>
              ${topProjects.map(p => `
                <tr>
                  <td>
                    <button class="task-title-btn" data-jump-project="${esc(p.projectId)}">${esc(p.name)}</button>
                  </td>
                  <td class="num">${p.taskCount}${p.subagentCount ? ` (+${p.subagentCount})` : ''}</td>
                  <td class="num">${p.models.length}</td>
                  <td class="num" title="${fmtExact(p.totalTokens)}">${fmtTokens(p.totalTokens)}</td>
                  <td class="num">${fmtCost(p.costUsd, s)}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      ` : '<div class="empty-box">尚無專案統計資料</div>'}
    </div>
  `;

  const modelsCard = `
    <div class="section-card">
      <div class="section-head">
        <h3 class="section-title">${isProjectScope ? '本專案使用的模型與費用明細' : '全域模型用量與費用佔比'}</h3>
        <button class="btn btn-xs" data-go-tab="pricing">調整模型單價</button>
      </div>
      ${topModels.length ? `
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>模型</th>
                <th class="num">請求</th>
                <th class="num">輸入</th>
                <th class="num">快取讀取</th>
                <th class="num">輸出</th>
                <th class="num">共多少 Token</th>
                <th class="num">佔比</th>
                <th class="num">預估金額</th>
              </tr>
            </thead>
            <tbody>
              ${topModels.map(m => `
                <tr>
                  <td><strong>${esc(m.modelLabel)}</strong></td>
                  <td class="num">${fmtExact(m.requests)}</td>
                  <td class="num">${fmtTokens(m.inputTokens)}</td>
                  <td class="num">${fmtTokens(m.cacheReadTokens)}</td>
                  <td class="num">${fmtTokens(m.outputTokens)}</td>
                  <td class="num" title="${fmtExact(m.totalTokens)}"><strong>${fmtTokens(m.totalTokens)}</strong></td>
                  <td class="num">${m.sharePercent}%</td>
                  <td class="num">${fmtCost(m.costUsd, s)}</td>
                </tr>
              `).join('')}
            </tbody>
            <tfoot>
              <tr>
                <td>${isProjectScope ? '本專案合計' : '全部合計'}</td>
                <td class="num">${fmtExact(sum.allTime.requests)}</td>
                <td class="num">${fmtTokens(sum.allTime.inputTokens)}</td>
                <td class="num">${fmtTokens(sum.allTime.cacheReadTokens)}</td>
                <td class="num">${fmtTokens(sum.allTime.outputTokens)}</td>
                <td class="num">${fmtTokens(sum.allTime.totalTokens)}</td>
                <td class="num">100%</td>
                <td class="num">${fmtCost(sum.allTime.costUsd, s)}</td>
              </tr>
            </tfoot>
          </table>
        </div>
      ` : '<div class="empty-box">尚無模型紀錄</div>'}
    </div>
  `;

  const recentTasksCard = SURFACE === 'sidebar' && recentTasks.length ? `
    <div class="section-card">
      <div class="section-head">
        <h3 class="section-title">最近活躍工作上下文概覽</h3>
        <button class="btn btn-xs" data-go-tab="tasks">查看全部 ${data.tasks.length} 個工作</button>
      </div>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>工作名稱</th>
              <th>專案</th>
              <th>目前上下文</th>
              <th class="num">累計 Token</th>
              <th class="num">預估金額</th>
            </tr>
          </thead>
          <tbody>
            ${recentTasks.map(t => {
              const ctx = t.context || {};
              const usage = s.includeSubagents !== false ? t.totalWithSubagents : t.usage;
              const ctxStr = ctx.maxTokens
                ? `${fmtTokens(ctx.usedTokens)} / ${fmtTokens(ctx.maxTokens)} (${ctx.usedPercent}%)`
                : fmtTokens(ctx.usedTokens);
              return `
                <tr>
                  <td><button class="task-title-btn" data-open-conv="${esc(t.id)}">${esc(t.title)}</button></td>
                  <td><span class="badge">${esc(t.projectName)}</span></td>
                  <td class="mono">${ctxStr}</td>
                  <td class="num">${fmtTokens(usage.totalTokens)}</td>
                  <td class="num">${fmtCost(usage.costUsd, s)}</td>
                </tr>
              `;
            }).join('')}
          </tbody>
        </table>
      </div>
    </div>
  ` : '';

  const kpiGridHtml = `
    <div class="kpi-grid">
      ${cards.map((c, idx) => `
        <div class="kpi-card ${c.hero ? 'hero' : ''} ${state.editMode ? 'editing' : ''}"
             data-kpi="${esc(c.key)}"
             ${state.editMode ? `draggable="true" data-drag-group="kpiCards" data-drag-id="${esc(c.key)}"` : ''}>
          ${state.editMode ? `
            <div class="kpi-drag-bar">
              <span class="drag-handle" title="拖曳調整 KPI 卡片順序">⋮⋮</span>
              <div class="drag-actions">
                <button type="button" class="btn btn-xs" data-move-group="kpiCards" data-move-id="${esc(c.key)}" data-move-dir="-1" ${idx === 0 ? 'disabled' : ''}>←</button>
                <button type="button" class="btn btn-xs" data-move-group="kpiCards" data-move-id="${esc(c.key)}" data-move-dir="1" ${idx >= cards.length - 1 ? 'disabled' : ''}>→</button>
              </div>
            </div>
          ` : ''}
          <div class="kpi-label">
            <span>${esc(c.title)}</span>
            <span>${esc(c.sub)}</span>
          </div>
          <div class="kpi-value mono" title="${fmtExact(c.b.totalTokens)} tokens">${fmtTokens(c.b.totalTokens)}</div>
          <div class="kpi-cost mono">${fmtCost(c.b.costUsd, s)}</div>
          <div class="kpi-sub mono">
            <span>輸入 ${fmtTokens(c.b.inputTokens)}</span>
            <span>快取 ${fmtTokens(c.b.cacheReadTokens)}</span>
            <span>輸出 ${fmtTokens(c.b.outputTokens)}</span>
          </div>
        </div>
      `).join('')}
    </div>
  `;

  const savingsBarHtml = `
    <div class="savings-bar">
      <span>
        <strong>快取命中率 ${sum.allTime.cacheHitPercent}%</strong> |
        若未啟用快取原價約 ${fmtCost(sum.allTime.uncachedCostUsd, s)}，快取估算已省下
        <strong>${fmtCost(sum.allTime.savingsUsd, s)}</strong>
      </span>
      <span class="muted small">共 ${fmtExact(sum.allTime.requests)} 次模型請求</span>
    </div>
  `;

  const projectsModelsHtml = isProjectScope
    ? modelsCard
    : SURFACE === 'sidebar'
      ? `<div class="overview-two-col">${projectsCard}${modelsCard}</div>`
      : `${projectsCard}${modelsCard}`;

  const sectionDefs = {
    kpiGrid: { title: '統計摘要卡片區 (小卡可左右拖曳)', html: kpiGridHtml },
    savingsBar: { title: '快取節省摘要列', html: savingsBarHtml },
    trend: { title: '近期每日 Token 趨勢', html: trendHtml },
    projectsModels: { title: isProjectScope ? '模型與費用明細' : '專案與模型明細', html: projectsModelsHtml },
    recentTasks: { title: '最近活躍工作上下文', html: recentTasksCard }
  };

  const visibleKeys = layoutOrder.overviewSections.filter(k => sectionDefs[k]?.html);
  return visibleKeys
    .map((key, idx) => wrapEditableBlock('overviewSections', key, sectionDefs[key].title, sectionDefs[key].html, idx, visibleKeys.length))
    .join('');
}

function renderProjects(data) {
  const s = data.settings;
  const q = state.projectSearch.trim().toLowerCase();
  let list = data.projects.filter(p => !q || p.name.toLowerCase().includes(q) || (p.path || '').toLowerCase().includes(q));
  if (state.projectSort === 'cost') list = [...list].sort((a, b) => b.costUsd - a.costUsd);
  else if (state.projectSort === 'recent') list = [...list].sort((a, b) => b.lastActiveMs - a.lastActiveMs);
  else list = [...list].sort((a, b) => b.totalTokens - a.totalTokens);

  return `
    <div class="toolbar">
      <input class="input grow" type="search" id="project-search" placeholder="搜尋專案名稱或路徑..." value="${esc(state.projectSearch)}" />
      <select class="select" id="project-sort">
        <option value="tokens" ${state.projectSort === 'tokens' ? 'selected' : ''}>依總 Token 排序</option>
        <option value="cost" ${state.projectSort === 'cost' ? 'selected' : ''}>依預估費用排序</option>
        <option value="recent" ${state.projectSort === 'recent' ? 'selected' : ''}>依最近活躍排序</option>
      </select>
      <button class="btn btn-xs" id="expand-all-proj">全部展開</button>
      <button class="btn btn-xs" id="collapse-all-proj">全部收合</button>
    </div>

    ${list.length ? list.map(p => {
      const open = state.expandedProjects.has(p.projectId);
      return `
        <div class="project-card">
          <div class="project-header card-collapse-head" data-toggle-project="${esc(p.projectId)}" role="button" tabindex="0">
            <div class="card-header-left">
              <div class="project-title-col">
                <div class="project-name">
                  <span>${esc(p.name)}</span>
                  <span class="badge">${p.taskCount} 個工作${p.subagentCount ? ` / ${p.subagentCount} 子代理` : ''}</span>
                  <span class="badge">${p.models.length} 個模型</span>
                </div>
                ${p.path ? `<div class="project-path">${esc(p.path)}</div>` : ''}
              </div>
            </div>
            <div class="card-header-right">
              <div class="project-metrics mono">
                <div>
                  <div><strong>${fmtTokens(p.totalTokens)}</strong> Token</div>
                  <div class="small muted">快取命中 ${p.cacheHitPercent}%</div>
                </div>
                <div>
                  <div class="kpi-cost">${fmtCost(p.costUsd, s)}</div>
                  <div class="small muted">${fmtExact(p.requests)} 次請求</div>
                </div>
              </div>
              ${renderExpandBtn('', open, '展開或收合專案明細')}
            </div>
          </div>
          ${open ? `
            <div class="project-body">
              <div class="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>使用模型</th>
                      <th class="num">請求</th>
                      <th class="num">輸入</th>
                      <th class="num">快取讀取</th>
                      <th class="num">輸出</th>
                      <th class="num">該模型共多少 Token</th>
                      <th class="num">佔比</th>
                      <th class="num">預估金額</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${p.models.length ? p.models.map(m => `
                      <tr>
                        <td><strong>${esc(m.modelLabel)}</strong></td>
                        <td class="num">${fmtExact(m.requests)}</td>
                        <td class="num">${fmtTokens(m.inputTokens)}</td>
                        <td class="num">${fmtTokens(m.cacheReadTokens)}</td>
                        <td class="num">${fmtTokens(m.outputTokens)}</td>
                        <td class="num" title="${fmtExact(m.totalTokens)}"><strong>${fmtTokens(m.totalTokens)}</strong></td>
                        <td class="num">${m.sharePercent}%</td>
                        <td class="num">${fmtCost(m.costUsd, s)}</td>
                      </tr>
                    `).join('') : `<tr><td colspan="8" class="muted">尚無模型請求</td></tr>`}
                  </tbody>
                  <tfoot>
                    <tr>
                      <td>專案合計 (共多少 Token)</td>
                      <td class="num">${fmtExact(p.requests)}</td>
                      <td class="num">${fmtTokens(p.inputTokens)}</td>
                      <td class="num">${fmtTokens(p.cacheReadTokens)}</td>
                      <td class="num">${fmtTokens(p.outputTokens)}</td>
                      <td class="num" title="${fmtExact(p.totalTokens)}">${fmtTokens(p.totalTokens)}</td>
                      <td class="num">100%</td>
                      <td class="num">${fmtCost(p.costUsd, s)}</td>
                    </tr>
                  </tfoot>
                </table>
              </div>
            </div>
          ` : ''}
        </div>
      `;
    }).join('') : '<div class="empty-box">找不到符合條件的專案</div>'}
  `;
}

function renderTasks(data) {
  const s = data.settings;
  const q = state.taskSearch.trim().toLowerCase();
  let list = data.tasks.filter(t => {
    if (state.taskProject !== 'all' && t.projectId !== state.taskProject) return false;
    if (q && !t.title.toLowerCase().includes(q) && !t.projectName.toLowerCase().includes(q)) return false;
    return true;
  });

  if (state.taskSort === 'context') {
    list = [...list].sort((a, b) => (b.context?.usedTokens || 0) - (a.context?.usedTokens || 0));
  } else if (state.taskSort === 'tokens') {
    list = [...list].sort((a, b) => (b.totalWithSubagents?.totalTokens || 0) - (a.totalWithSubagents?.totalTokens || 0));
  } else if (state.taskSort === 'cost') {
    list = [...list].sort((a, b) => (b.totalWithSubagents?.costUsd || 0) - (a.totalWithSubagents?.costUsd || 0));
  } else {
    list = [...list].sort((a, b) => (b.updateTimeMs || 0) - (a.updateTimeMs || 0));
  }

  return `
    <div class="toolbar">
      <input class="input grow" type="search" id="task-search" placeholder="搜尋工作名稱..." value="${esc(state.taskSearch)}" />
      ${data.scope === 'project' ? '' : `
      <select class="select" id="task-project">
        <option value="all">全部專案 (${data.tasks.length})</option>
        ${data.projects.map(p => `
          <option value="${esc(p.projectId)}" ${state.taskProject === p.projectId ? 'selected' : ''}>${esc(p.name)}</option>
        `).join('')}
      </select>`}
      <select class="select" id="task-sort">
        <option value="recent" ${state.taskSort === 'recent' ? 'selected' : ''}>依最近更新</option>
        <option value="context" ${state.taskSort === 'context' ? 'selected' : ''}>依目前上下文最大</option>
        <option value="tokens" ${state.taskSort === 'tokens' ? 'selected' : ''}>依累計 Token 最多</option>
        <option value="cost" ${state.taskSort === 'cost' ? 'selected' : ''}>依預估費用最高</option>
      </select>
      <button class="btn btn-xs" id="expand-all-tasks">全部展開</button>
      <button class="btn btn-xs" id="collapse-all-tasks">全部收合</button>
    </div>

    <div class="task-list">
      ${list.length ? list.map(t => {
        const ctx = t.context || {};
        const pct = ctx.usedPercent;
        const tone = ctxTone(pct);
        const ctxOpen = state.expandedTaskCtx.has(t.id);
        const subOpen = state.expandedTaskSub.has(t.id);
        const isCurrent = t.id === window.sidecar?.conversationId;
        const ctxText = ctx.maxTokens
          ? `${fmtTokens(ctx.usedTokens)} / ${fmtTokens(ctx.maxTokens)} (${pct}%)`
          : `${fmtTokens(ctx.usedTokens)} Token`;

        return `
          <div class="task-card">
            <div class="card-collapse-head">
              <div class="card-header-left">
                <button class="task-title-btn" data-open-conv="${esc(t.id)}" title="點擊切換到此工作對話">
                  ${isCurrent ? '[目前] ' : ''}${esc(t.title)}
                </button>
                <span class="badge">${esc(t.projectName)}</span>
                ${t.runState === 'RUN_STATE_RUNNING' ? '<span class="badge badge-ok">執行中</span>' : ''}
                ${ctx.currentModelLabel ? `<span class="badge badge-accent">${esc(ctx.currentModelLabel)}</span>` : ''}
                ${t.subagentCount > 0 ? `<span class="badge">${t.subagentCount} 子代理</span>` : ''}
              </div>
              <div class="card-header-right">
                ${ctx.categories?.length || ctx.modelContexts?.length ? renderExpandBtn(`data-toggle-ctx="${esc(t.id)}"`, ctxOpen, '展開或收合上下文詳細') : ''}
              </div>
            </div>

            <div class="ctx-meta-row mono">
              <span>
                上下文: <strong>${ctxText}</strong>
                | 峰值 ${fmtTokens(ctx.peakTokens)}
                | 壓縮 ${ctx.compactions || 0} 次
                ${ctx.compacted ? '(已壓縮)' : ''}
              </span>
              <span>更新: ${fmtTime(t.updateTimeMs)}</span>
            </div>

            ${renderProgressBar(pct, tone)}

            <div class="ctx-meta-row mono">
              <span>
                主對話累計: <strong>${fmtTokens(t.usage.totalTokens)}</strong>
                (輸入 ${fmtTokens(t.usage.inputTokens)} / 快取 ${fmtTokens(t.usage.cacheReadTokens)} / 輸出 ${fmtTokens(t.usage.outputTokens)})
                | <strong>${fmtCost(t.usage.costUsd, s)}</strong>
                ${t.subagentCount > 0 ? ` | 含子代理共 <strong>${fmtTokens(t.totalWithSubagents.totalTokens)}</strong> (${fmtCost(t.totalWithSubagents.costUsd, s)})` : ''}
              </span>
              <span class="task-tags">
                ${t.subagentCount > 0 ? `<button class="btn btn-xs" data-toggle-sub="${esc(t.id)}">${subOpen ? '收合子代理' : `展開子代理 (${t.subagentCount})`}</button>` : ''}
              </span>
            </div>

            ${ctxOpen && (ctx.categories?.length || ctx.modelContexts?.length) ? renderContextDetailPanel(`task:${t.id}`, ctx, t.models, s) : ''}

            ${subOpen && t.children?.length ? `
              <div class="subagent-box">
                ${t.children.map(ch => `
                  <div class="subagent-item mono">
                    <div class="ctx-meta-row">
                      <strong>${esc(ch.title)}</strong>
                      <span>${fmtTime(ch.updateTimeMs)}</span>
                    </div>
                    <div class="ctx-meta-row">
                      <span>上下文: ${ch.context?.maxTokens ? `${fmtTokens(ch.context.usedTokens)} / ${fmtTokens(ch.context.maxTokens)} (${ch.context.usedPercent}%)` : fmtTokens(ch.context?.usedTokens)}</span>
                      <span>消耗: <strong>${fmtTokens(ch.usage.totalTokens)}</strong> (${fmtCost(ch.usage.costUsd, s)})</span>
                    </div>
                  </div>
                `).join('')}
              </div>
            ` : ''}
          </div>
        `;
      }).join('') : '<div class="empty-box">找不到符合條件的工作紀錄</div>'}
    </div>
  `;
}

function renderTime(data) {
  const s = data.settings;
  const gran = state.timeGranularity;
  const rows = data.timeSeries[gran] || [];
  const chartRows = rows.slice(0, 28).reverse();
  const maxTokens = Math.max(1, ...chartRows.map(r => r.totalTokens));
  const totals = rows.reduce(
    (acc, r) => {
      acc.requests += r.requests;
      acc.inputTokens += r.inputTokens;
      acc.cacheReadTokens += r.cacheReadTokens;
      acc.outputTokens += r.outputTokens;
      acc.totalTokens += r.totalTokens;
      acc.costUsd += r.costUsd;
      return acc;
    },
    { requests: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0 }
  );

  const granTitle = { daily: '每天', weekly: '每個禮拜', monthly: '每月', yearly: '每年' }[gran];

  return `
    <div class="section-card">
      <div class="section-head">
        <div class="seg-group">
          <button class="seg-btn ${gran === 'daily' ? 'active' : ''}" data-gran="daily">每天</button>
          <button class="seg-btn ${gran === 'weekly' ? 'active' : ''}" data-gran="weekly">每個禮拜</button>
          <button class="seg-btn ${gran === 'monthly' ? 'active' : ''}" data-gran="monthly">每月</button>
          <button class="seg-btn ${gran === 'yearly' ? 'active' : ''}" data-gran="yearly">每年</button>
        </div>
        <span class="small muted">總計: <strong>${fmtTokens(totals.totalTokens)}</strong> Token | <strong>${fmtCost(totals.costUsd, s)}</strong></span>
      </div>

      ${chartRows.length ? `
        <div class="bar-chart">
          ${chartRows.map(r => {
            const h = Math.max(3, Math.round((r.totalTokens / maxTokens) * 100));
            const shortLabel = gran === 'daily' ? r.key.slice(5) : gran === 'weekly' ? r.key.slice(5) : r.key;
            return `
              <div class="bar-col" title="${esc(r.label)}: ${fmtExact(r.totalTokens)} Token (${fmtCost(r.costUsd, s)})">
                <div class="bar-fill" style="height: ${h}%"></div>
                <div class="bar-label mono">${esc(shortLabel)}</div>
              </div>
            `;
          }).join('')}
        </div>
      ` : '<div class="empty-box">尚無時間序列資料</div>'}

      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>${granTitle}區間</th>
              <th class="num">請求</th>
              <th class="num">輸入</th>
              <th class="num">快取讀取</th>
              <th class="num">輸出</th>
              <th class="num">共多少 Token</th>
              <th class="num">預估金額</th>
            </tr>
          </thead>
          <tbody>
            ${rows.map(r => `
              <tr>
                <td class="mono"><strong>${esc(r.label)}</strong></td>
                <td class="num">${fmtExact(r.requests)}</td>
                <td class="num">${fmtTokens(r.inputTokens)}</td>
                <td class="num">${fmtTokens(r.cacheReadTokens)}</td>
                <td class="num">${fmtTokens(r.outputTokens)}</td>
                <td class="num" title="${fmtExact(r.totalTokens)}"><strong>${fmtTokens(r.totalTokens)}</strong></td>
                <td class="num">${fmtCost(r.costUsd, s)}</td>
              </tr>
            `).join('')}
          </tbody>
          <tfoot>
            <tr>
              <td>全部總計 (共多少 Token)</td>
              <td class="num">${fmtExact(totals.requests)}</td>
              <td class="num">${fmtTokens(totals.inputTokens)}</td>
              <td class="num">${fmtTokens(totals.cacheReadTokens)}</td>
              <td class="num">${fmtTokens(totals.outputTokens)}</td>
              <td class="num" title="${fmtExact(totals.totalTokens)}">${fmtTokens(totals.totalTokens)}</td>
              <td class="num">${fmtCost(totals.costUsd, s)}</td>
            </tr>
          </tfoot>
        </table>
      </div>
    </div>
  `;
}

function renderPricing(data) {
  const s = data.settings;
  const cur = s.currency || 'TWD';
  const curRate = s.fxRates?.[cur] ?? 32.5;

  // Build merged model list: all used models + any default models not yet used
  const usedKeys = new Set(data.models.map(m => m.modelKey));
  const extraDefaults = Object.entries(data.defaultRates || {})
    .filter(([key]) => !usedKeys.has(key))
    .map(([key, def]) => ({
      modelKey: key,
      modelLabel: def.label,
      totalTokens: 0,
      costUsd: 0,
      rate: s.customRates?.[key]
        ? { ...s.customRates[key], isCustom: true }
        : { input: def.input, cache: def.cache, output: def.output, isCustom: false },
      defaultNote: def.note || ''
    }));
  const allRows = [...data.models, ...extraDefaults];

  return `
    <div class="section-card">
      <div class="section-head">
        <h3 class="section-title">幣別與匯率設定</h3>
        <button class="btn btn-xs" id="btn-refresh-fx">抓取最新匯率</button>
      </div>
      <div class="settings-grid">
        <div class="field-group">
          <label class="field-label" for="set-ui-theme">介面主題風格</label>
          <select class="select" id="set-ui-theme">
            <option value="m3e" ${(s.uiTheme || 'm3e') === 'm3e' ? 'selected' : ''}>Google M3E (Material 3 Expressive)</option>
            <option value="default" ${s.uiTheme === 'default' ? 'selected' : ''}>簡約預設</option>
          </select>
        </div>
        <div class="field-group">
          <label class="field-label" for="set-m3e-palette">M3E 主色系</label>
          <select class="select" id="set-m3e-palette" ${(s.uiTheme || 'm3e') !== 'm3e' ? 'disabled' : ''}>
            <option value="blue" ${(s.m3ePalette || 'blue') === 'blue' ? 'selected' : ''}>海藍 (Ocean Blue)</option>
            <option value="green" ${s.m3ePalette === 'green' ? 'selected' : ''}>森綠 (Forest Green)</option>
            <option value="violet" ${s.m3ePalette === 'violet' ? 'selected' : ''}>紫羅蘭 (Violet)</option>
          </select>
        </div>
        <div class="field-group">
          <label class="field-label" for="set-currency">主顯示幣別</label>
          <select class="select" id="set-currency">
            <option value="TWD" ${cur === 'TWD' ? 'selected' : ''}>新台幣 (NT$ / TWD)</option>
            <option value="USD" ${cur === 'USD' ? 'selected' : ''}>美元 ($ / USD)</option>
            <option value="HKD" ${cur === 'HKD' ? 'selected' : ''}>港幣 (HK$ / HKD)</option>
            <option value="CNY" ${cur === 'CNY' ? 'selected' : ''}>人民幣 (¥ / CNY)</option>
          </select>
        </div>
        <div class="field-group">
          <label class="field-label" for="set-display-mode">金額顯示格式</label>
          <select class="select" id="set-display-mode">
            <option value="dual" ${s.displayMode === 'dual' ? 'selected' : ''}>雙幣對照 (NT$ + USD)</option>
            <option value="local" ${s.displayMode === 'local' ? 'selected' : ''}>僅顯示主幣別</option>
            <option value="usd" ${s.displayMode === 'usd' ? 'selected' : ''}>僅顯示美元 (USD)</option>
          </select>
        </div>
        <div class="field-group">
          <label class="field-label" for="set-fx-rate">1 USD 兌 ${esc(cur)} 匯率</label>
          <div class="toolbar">
            <input class="input" style="width: 90px" type="number" step="0.01" id="set-fx-rate" value="${curRate}" ${cur === 'USD' ? 'disabled' : ''} />
            <button class="btn btn-primary btn-xs" id="btn-save-fx">套用</button>
          </div>
        </div>
      </div>
      <label style="display:flex;align-items:center;gap:6px;font-size:12px;cursor:pointer;">
        <input type="checkbox" id="set-promo" ${s.useHistoricalPromoPricing !== false ? 'checked' : ''} />
        <span>2026-12-01 前的 Gemini 4 Carbon / Argon 自動套用當時預覽優惠單價 ($2 / $0.1 / $10)</span>
      </label>
      <div class="small muted">
        計價公式: (一般輸入 Token * Input 單價 + 快取讀取 Token * Cache 單價 + 輸出 Token * Output 單價) / 1,000,000 (單位: USD / 百萬 Token)。
      </div>
    </div>

    <div class="section-card">
      <div class="section-head">
        <h3 class="section-title">各模型單價表 (USD / 百萬 Token)</h3>
        <button class="btn btn-xs" id="btn-reset-rates">全部還原預設單價</button>
      </div>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>模型</th>
              <th class="num">Input ($)</th>
              <th class="num">Cache ($)</th>
              <th class="num">Output ($)</th>
              <th class="num">累計 Token</th>
              <th class="num">預估費用</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            ${allRows.map(m => `
              <tr data-rate-row="${esc(m.modelKey)}">
                <td>
                  <strong>${esc(m.modelLabel)}</strong>
                  ${m.rate?.isCustom ? ' <span class="badge badge-accent">自訂</span>' : ''}
                  ${m.defaultNote ? `<div class="small muted">${esc(m.defaultNote)}</div>` : ''}
                </td>
                <td class="num"><input class="input rate-input" data-field="input" type="number" step="0.01" min="0" value="${m.rate?.input ?? 0}" /></td>
                <td class="num"><input class="input rate-input" data-field="cache" type="number" step="0.005" min="0" value="${m.rate?.cache ?? 0}" /></td>
                <td class="num"><input class="input rate-input" data-field="output" type="number" step="0.05" min="0" value="${m.rate?.output ?? 0}" /></td>
                <td class="num">${m.totalTokens ? fmtTokens(m.totalTokens) : '--'}</td>
                <td class="num">${m.totalTokens ? fmtCost(m.costUsd, s) : '--'}</td>
                <td><button class="btn btn-xs" data-save-rate="${esc(m.modelKey)}">儲存</button></td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
    </div>
  `;
}

function render() {
  const root = document.getElementById('app');
  if (!root) return;

  if (state.loading && !state.data) {
    root.innerHTML = '<div class="loading-box">正在掃描本機對話與 Token 統計資料...</div>';
    return;
  }
  if (state.error && !state.data) {
    root.innerHTML = `<div class="error-box">無法載入用量資料: ${esc(state.error)}<br/><br/><button class="btn" id="btn-retry">重試</button></div>`;
    document.getElementById('btn-retry')?.addEventListener('click', () => loadDashboard({ force: true }));
    return;
  }

  const data = state.data;
  const s = data.settings;
  document.documentElement.dataset.uiTheme = s.uiTheme || 'm3e';
  document.documentElement.dataset.m3ePalette = s.m3ePalette || 'blue';
  const isM3e = (s.uiTheme || 'm3e') === 'm3e';
  const activePalette = s.m3ePalette || 'blue';
  const isProjectScope = data.scope === 'project';
  if (isProjectScope && state.tab === 'projects') state.tab = 'overview';

  let bodyHtml = '';
  if (state.tab === 'overview') bodyHtml = renderOverview(data);
  else if (state.tab === 'projects') bodyHtml = renderProjects(data);
  else if (state.tab === 'tasks') bodyHtml = renderTasks(data);
  else if (state.tab === 'time') bodyHtml = renderTime(data);
  else if (state.tab === 'pricing') bodyHtml = renderPricing(data);

  const headerTitle = isProjectScope && data.scopedProject
    ? `儀表板 — ${data.scopedProject.name}`
    : SURFACE === 'sidebar'
      ? '用量總覽 (全部專案)'
      : '儀表板';
  const headerMeta = isProjectScope
    ? `本專案 ${data.meta.convCount} 個對話 | ${data.meta.scannedInMs}ms`
    : `全部 ${data.projects.length} 個專案 / ${data.meta.dbCount} 個對話 | ${data.meta.scannedInMs}ms`;

  const layoutOrder = getLayoutOrder(data);
  const tabsAreaHtml = `
    <div>
      <div class="tabs">
        <button class="tab-btn ${state.tab === 'overview' ? 'active' : ''}" data-tab="overview">${isProjectScope ? '總覽' : '總覽'}</button>
        ${isProjectScope ? '' : `<button class="tab-btn ${state.tab === 'projects' ? 'active' : ''}" data-tab="projects">專案與模型 (${data.projects.length})</button>`}
        <button class="tab-btn ${state.tab === 'tasks' ? 'active' : ''}" data-tab="tasks">${isProjectScope ? `上下文 (${data.tasks.length})` : `工作上下文 (${data.tasks.length})`}</button>
        <button class="tab-btn ${state.tab === 'time' ? 'active' : ''}" data-tab="time">${isProjectScope ? '日/週/月/年' : '日 / 週 / 月 / 年'}</button>
        <button class="tab-btn ${state.tab === 'pricing' ? 'active' : ''}" data-tab="pricing">${isProjectScope ? '設定' : '單價與設定'}</button>
      </div>
      ${bodyHtml}
    </div>
  `;

  const mainBlockDefs = {
    bgTasks: { title: '背景任務', html: SURFACE === 'aux' ? renderBackgroundTasksCard(state.liveTask) : '' },
    liveTask: { title: '任務進度', html: SURFACE === 'aux' ? renderLiveTaskCard(state.liveTask) : '' },
    env: { title: '環境資訊', html: SURFACE === 'aux' ? renderEnvCard(data) : '' },
    activeBanner: { title: '目前工作', html: renderActiveBanner(data) },
    tabsArea: { title: '主要統計頁籤與內容區', html: tabsAreaHtml }
  };
  const visibleMainKeys = layoutOrder.mainBlocks.filter(k => mainBlockDefs[k]?.html);
  const mainBlocksHtml = visibleMainKeys
    .map((key, idx) => wrapEditableBlock('mainBlocks', key, mainBlockDefs[key].title, mainBlockDefs[key].html, idx, visibleMainKeys.length))
    .join('');

  root.innerHTML = `
    <div class="topbar">
      <div class="brand">
        <span class="m3-brand-shape" aria-hidden="true">
          <svg viewBox="0 0 32 32">
            <path fill="currentColor" d="M16 1.5c1.7 0 2.7 2.2 4.3 2.8 1.5.6 3.5-.6 4.7.6 1.2 1.2 0 3.2.6 4.7.6 1.6 2.8 2.6 2.8 4.3s-2.2 2.7-2.8 4.3c-.6 1.5.6 3.5-.6 4.7-1.2 1.2-3.2 0-4.7.6-1.6.6-2.6 2.8-4.3 2.8s-2.7-2.2-4.3-2.8c-1.5-.6-3.5.6-4.7-.6-1.2-1.2 0-3.2-.6-4.7C3.7 18.7 1.5 17.7 1.5 16s2.2-2.7 2.8-4.3c.6-1.5-.6-3.5.6-4.7 1.2-1.2 3.2 0 4.7-.6C11.3 3.7 12.3 1.5 16 1.5z"/>
            <rect x="10" y="16" width="3" height="6" rx="1.5" fill="var(--m3-on-primary-container, #fff)"/>
            <rect x="14.5" y="11.5" width="3" height="10.5" rx="1.5" fill="var(--m3-on-primary-container, #fff)"/>
            <rect x="19" y="13.5" width="3" height="8.5" rx="1.5" fill="var(--m3-on-primary-container, #fff)"/>
          </svg>
        </span>
        <h1 class="brand-title">${esc(headerTitle)}</h1>
        ${isProjectScope ? '<span class="badge badge-accent">目前專案</span>' : '<span class="badge">全部專案</span>'}
        <span class="brand-meta mono">${esc(headerMeta)}</span>
      </div>
      <div class="topbar-actions">
        <button class="btn" id="btn-refresh" ${state.refreshing ? 'disabled' : ''}>
          ${state.refreshing ? '更新中...' : '重新整理'}
        </button>
        <button class="btn ${state.editMode ? 'btn-primary' : ''}" id="btn-edit-layout">
          ${state.editMode ? '完成編輯' : '編輯'}
        </button>
        <button class="btn ${state.drawerOpen ? 'btn-primary' : ''}" id="btn-toggle-drawer">
          選項 ${state.drawerOpen ? '▴' : '▾'}
        </button>
      </div>
    </div>

    ${state.drawerOpen ? renderControlDrawer(data) : ''}
    ${state.editMode ? `
      <div class="edit-banner">
        <span>編輯排版模式：大區塊只能與大區塊交換，小卡片與小卡片交換。可拖曳或點擊箭頭按鈕移動，完成後按「完成編輯」。</span>
        <button type="button" class="btn btn-xs btn-primary" id="btn-finish-edit">完成編輯</button>
      </div>
    ` : ''}

    ${mainBlocksHtml}

    ${state.toast ? `<div class="toast">${esc(state.toast)}</div>` : ''}
  `;

  bindEvents();
}

function applyLayoutReorder(group, fromId, targetIdOrDir, isDelta = false) {
  const orderMap = getLayoutOrder(state.data);
  const arr = [...(orderMap[group] || [])];
  const fromIdx = arr.indexOf(fromId);
  if (fromIdx < 0) return;

  if (isDelta) {
    const visibleIds = [...document.querySelectorAll(`[data-drag-group="${CSS.escape(group)}"]`)].map(el =>
      el.getAttribute('data-drag-id')
    );
    const visIdx = visibleIds.indexOf(fromId);
    const swapTargetId = visIdx >= 0 ? visibleIds[visIdx + targetIdOrDir] : null;
    if (!swapTargetId) return;
    const toIdx = arr.indexOf(swapTargetId);
    if (toIdx < 0) return;
    [arr[fromIdx], arr[toIdx]] = [arr[toIdx], arr[fromIdx]];
  } else {
    const toIdx = arr.indexOf(targetIdOrDir);
    if (toIdx < 0 || toIdx === fromIdx) return;
    const [moved] = arr.splice(fromIdx, 1);
    arr.splice(toIdx, 0, moved);
  }

  const nextOrder = { ...orderMap, [group]: arr };
  if (state.data?.settings) {
    state.data.settings.layoutOrder = nextOrder;
  }
  render();
  void updateSettings({ layoutOrder: nextOrder }, '已更新卡片順序');
}

function bindEvents() {
  document.getElementById('btn-refresh')?.addEventListener('click', () => loadDashboard({ force: true }));
  document.getElementById('btn-toggle-drawer')?.addEventListener('click', () => {
    state.drawerOpen = !state.drawerOpen;
    render();
  });
  document.getElementById('btn-edit-layout')?.addEventListener('click', () => {
    state.editMode = !state.editMode;
    render();
  });
  document.getElementById('btn-finish-edit')?.addEventListener('click', () => {
    state.editMode = false;
    render();
  });
  document.getElementById('btn-expand-all-cards')?.addEventListener('click', () => {
    state.bgCardOpen = true;
    state.taskCardOpen = true;
    state.envCardOpen = true;
    state.activeBannerOpen = true;
    state.ctxBreakdownScopes.add('active');
    for (const p of state.data?.projects || []) state.expandedProjects.add(p.projectId);
    for (const t of state.data?.tasks || []) {
      state.expandedTaskCtx.add(t.id);
      state.ctxBreakdownScopes.add(`task:${t.id}`);
    }
    showToast('已展開全部卡片');
  });
  document.getElementById('btn-collapse-all-cards')?.addEventListener('click', () => {
    state.bgCardOpen = false;
    state.taskCardOpen = false;
    state.envCardOpen = false;
    state.activeBannerOpen = false;
    state.ctxBreakdownScopes.clear();
    state.expandedCtxCats.clear();
    state.expandedProjects.clear();
    state.expandedTaskCtx.clear();
    showToast('已收合全部卡片');
  });
  document.getElementById('btn-reset-layout')?.addEventListener('click', () => {
    updateSettings({ resetLayoutOrder: true }, '已還原預設排版');
  });

  for (const btn of document.querySelectorAll('[data-move-group][data-move-id][data-move-dir]')) {
    btn.addEventListener('click', e => {
      e.stopPropagation();
      const group = btn.getAttribute('data-move-group');
      const id = btn.getAttribute('data-move-id');
      const dir = Number(btn.getAttribute('data-move-dir'));
      if (group && id && (dir === -1 || dir === 1)) {
        applyLayoutReorder(group, id, dir, true);
      }
    });
  }

  if (state.editMode) {
    let dragSource = null;
    for (const el of document.querySelectorAll('[data-drag-group][data-drag-id]')) {
      el.addEventListener('dragstart', e => {
        if (dragSource) return;
        const group = el.getAttribute('data-drag-group');
        const id = el.getAttribute('data-drag-id');
        dragSource = { group, id };
        if (e.dataTransfer) {
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/plain', `${group}:${id}`);
        }
        e.stopPropagation();
      });
      el.addEventListener('dragover', e => {
        if (!dragSource) return;
        const group = el.getAttribute('data-drag-group');
        const id = el.getAttribute('data-drag-id');
        if (group !== dragSource.group || id === dragSource.id) return;
        e.preventDefault();
        e.stopPropagation();
        el.classList.add('drag-over');
      });
      el.addEventListener('dragleave', () => {
        el.classList.remove('drag-over');
      });
      el.addEventListener('drop', e => {
        el.classList.remove('drag-over');
        if (!dragSource) return;
        const group = el.getAttribute('data-drag-group');
        const id = el.getAttribute('data-drag-id');
        if (group !== dragSource.group || id === dragSource.id) return;
        e.preventDefault();
        e.stopPropagation();
        const src = dragSource;
        dragSource = null;
        applyLayoutReorder(group, src.id, id, false);
      });
      el.addEventListener('dragend', () => {
        dragSource = null;
        for (const node of document.querySelectorAll('.drag-over')) node.classList.remove('drag-over');
      });
    }
  }

  document.getElementById('toggle-bg-card')?.addEventListener('click', () => {
    state.bgCardOpen = !state.bgCardOpen;
    render();
  });
  document.getElementById('toggle-task-card')?.addEventListener('click', () => {
    state.taskCardOpen = !state.taskCardOpen;
    render();
  });
  document.getElementById('toggle-task-detail')?.addEventListener('click', () => {
    state.taskDetailOpen = !state.taskDetailOpen;
    render();
  });
  for (const el of document.querySelectorAll('[data-tool-idx]')) {
    el.addEventListener('click', () => {
      const key = el.getAttribute('data-tool-idx');
      if (state.expandedToolIndices.has(key)) state.expandedToolIndices.delete(key);
      else state.expandedToolIndices.add(key);
      render();
    });
  }
  document.getElementById('toggle-active-detail')?.addEventListener('click', () => {
    state.activeBannerOpen = !state.activeBannerOpen;
    render();
  });
  for (const el of document.querySelectorAll('[data-toggle-bd]')) {
    el.addEventListener('click', () => {
      const scope = el.getAttribute('data-toggle-bd');
      if (state.ctxBreakdownScopes.has(scope)) state.ctxBreakdownScopes.delete(scope);
      else state.ctxBreakdownScopes.add(scope);
      render();
    });
  }
  for (const el of document.querySelectorAll('[data-orch-scope][data-orch-key]')) {
    el.addEventListener('click', () => {
      const scope = el.getAttribute('data-orch-scope');
      const key = el.getAttribute('data-orch-key');
      if (scope && key) {
        state.selectedOrchModel.set(scope, key);
        state.ctxBreakdownScopes.add(scope);
        render();
      }
    });
  }
  for (const el of document.querySelectorAll('[data-ctx-cat]')) {
    el.addEventListener('click', () => {
      const catKey = el.getAttribute('data-ctx-cat');
      if (state.expandedCtxCats.has(catKey)) state.expandedCtxCats.delete(catKey);
      else state.expandedCtxCats.add(catKey);
      render();
    });
  }
  document.getElementById('toggle-env-card')?.addEventListener('click', () => {
    state.envCardOpen = !state.envCardOpen;
    render();
  });
  document.getElementById('btn-stop-task')?.addEventListener('click', () => cancelRunningTask());
  document.getElementById('btn-env-settings')?.addEventListener('click', () => {
    state.tab = 'pricing';
    render();
  });
  document.getElementById('btn-copy-env-path')?.addEventListener('click', async () => {
    const p = state.data?.scopedProject?.path;
    if (!p) return;
    try {
      await navigator.clipboard.writeText(p);
      showToast('已複製專案路徑');
    } catch {
      showToast(p);
    }
  });
  document.getElementById('btn-export-csv')?.addEventListener('click', () => exportCsvReport(state.data));
  document.getElementById('btn-export-json')?.addEventListener('click', () => exportJsonReport(state.data));
  document.getElementById('btn-export-backup')?.addEventListener('click', async () => {
    try {
      showToast('正在打包遷移備份...');
      const backup = await apiPost('/api/backup/export', {});
      const dateStr = state.data?.meta?.todayKey || new Date().toISOString().slice(0, 10);
      triggerDownload(`usage-dashboard-backup-${dateStr}.json`, JSON.stringify(backup), 'application/json;charset=utf-8');
      const nConv = Object.keys(backup?.conversations || {}).length;
      showToast(`已匯出遷移備份 (含 ${nConv} 個對話)`);
    } catch (err) {
      showToast(`匯出遷移備份失敗: ${err.message}`);
    }
  });
  document.getElementById('btn-import-backup')?.addEventListener('click', () => {
    document.getElementById('input-import-backup')?.click();
  });
  document.getElementById('input-import-backup')?.addEventListener('change', async e => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      showToast('正在匯入並合併紀錄...');
      const res = await apiPost('/api/backup/import', { backup: parsed, importSettings: true, importHistory: true });
      if (res?.dashboard) {
        state.data = res.dashboard;
        syncAutoRefreshTimer();
      }
      showToast(`匯入完成：合併 ${res?.importedCount || 0} 筆新紀錄 (累計 ${res?.totalImportedStored || 0} 筆)`);
    } catch (err) {
      showToast(`匯入失敗: ${err.message}`);
    }
  });
  for (const el of document.querySelectorAll('[data-palette]')) {
    el.addEventListener('click', () => {
      const pal = el.getAttribute('data-palette');
      const labels = { blue: '海藍', green: '森綠', violet: '紫羅蘭' };
      updateSettings({ m3ePalette: pal }, `已切換 M3E ${labels[pal] || pal} 色系`);
    });
  }
  document.getElementById('quick-theme')?.addEventListener('change', e => {
    updateSettings({ uiTheme: e.target.value }, e.target.value === 'm3e' ? '已切換為 Google M3E 主題' : '已切換為簡約預設主題');
  });
  document.getElementById('quick-mode')?.addEventListener('change', e => {
    updateSettings({ displayMode: e.target.value }, '已切換顯示格式');
  });
  document.getElementById('toggle-auto-refresh')?.addEventListener('click', () => {
    const next = state.data?.settings?.autoRefresh === false;
    updateSettings({ autoRefresh: next }, next ? '已開啟自動即時同步 (20s)' : '已關閉自動即時同步');
  });
  document.getElementById('toggle-subagents')?.addEventListener('click', () => {
    const next = state.data?.settings?.includeSubagents === false;
    updateSettings({ includeSubagents: next }, next ? '已開啟工作併計子代理' : '已切換為僅顯示主對話');
  });
  document.getElementById('toggle-promo')?.addEventListener('click', () => {
    const next = state.data?.settings?.useHistoricalPromoPricing === false;
    updateSettings({ useHistoricalPromoPricing: next }, next ? '已套用 12/1 前優惠價' : '已改為統一套用最新標準價');
  });

  for (const el of document.querySelectorAll('[data-tab]')) {
    el.addEventListener('click', () => {
      state.tab = el.getAttribute('data-tab');
      render();
    });
  }

  for (const el of document.querySelectorAll('[data-go-tab]')) {
    el.addEventListener('click', () => {
      state.tab = el.getAttribute('data-go-tab');
      render();
    });
  }

  for (const el of document.querySelectorAll('[data-jump-project]')) {
    el.addEventListener('click', () => {
      const pid = el.getAttribute('data-jump-project');
      state.tab = 'projects';
      state.expandedProjects.add(pid);
      render();
    });
  }

  // Projects tab controls
  document.getElementById('project-search')?.addEventListener('input', e => {
    state.projectSearch = e.target.value;
    render();
  });
  document.getElementById('project-sort')?.addEventListener('change', e => {
    state.projectSort = e.target.value;
    render();
  });
  document.getElementById('expand-all-proj')?.addEventListener('click', () => {
    for (const p of state.data?.projects || []) state.expandedProjects.add(p.projectId);
    render();
  });
  document.getElementById('collapse-all-proj')?.addEventListener('click', () => {
    state.expandedProjects.clear();
    render();
  });
  for (const el of document.querySelectorAll('[data-toggle-project]')) {
    el.addEventListener('click', () => {
      const pid = el.getAttribute('data-toggle-project');
      if (state.expandedProjects.has(pid)) state.expandedProjects.delete(pid);
      else state.expandedProjects.add(pid);
      render();
    });
  }

  // Tasks tab controls
  document.getElementById('expand-all-tasks')?.addEventListener('click', () => {
    for (const t of state.data?.tasks || []) {
      state.expandedTaskCtx.add(t.id);
      state.ctxBreakdownScopes.add(`task:${t.id}`);
    }
    render();
  });
  document.getElementById('collapse-all-tasks')?.addEventListener('click', () => {
    state.expandedTaskCtx.clear();
    render();
  });
  document.getElementById('task-search')?.addEventListener('input', e => {
    state.taskSearch = e.target.value;
    render();
  });
  document.getElementById('task-project')?.addEventListener('change', e => {
    state.taskProject = e.target.value;
    render();
  });
  document.getElementById('task-sort')?.addEventListener('change', e => {
    state.taskSort = e.target.value;
    render();
  });
  for (const el of document.querySelectorAll('[data-open-conv]')) {
    el.addEventListener('click', () => {
      const cid = el.getAttribute('data-open-conv');
      if (cid && window.sidecar?.ui?.toggleConversation) {
        window.sidecar.ui.toggleConversation(cid);
      }
    });
  }
  for (const el of document.querySelectorAll('[data-toggle-ctx]')) {
    el.addEventListener('click', () => {
      const id = el.getAttribute('data-toggle-ctx');
      if (state.expandedTaskCtx.has(id)) state.expandedTaskCtx.delete(id);
      else state.expandedTaskCtx.add(id);
      render();
    });
  }
  for (const el of document.querySelectorAll('[data-toggle-sub]')) {
    el.addEventListener('click', () => {
      const id = el.getAttribute('data-toggle-sub');
      if (state.expandedTaskSub.has(id)) state.expandedTaskSub.delete(id);
      else state.expandedTaskSub.add(id);
      render();
    });
  }

  // Time tab controls
  for (const el of document.querySelectorAll('[data-gran]')) {
    el.addEventListener('click', () => {
      state.timeGranularity = el.getAttribute('data-gran');
      render();
    });
  }

  // Pricing tab controls
  document.getElementById('set-ui-theme')?.addEventListener('change', e => {
    updateSettings({ uiTheme: e.target.value }, e.target.value === 'm3e' ? '已切換為 Google M3E 主題' : '已切換為簡約預設主題');
  });
  document.getElementById('set-m3e-palette')?.addEventListener('change', e => {
    const labels = { blue: '海藍', green: '森綠', violet: '紫羅蘭' };
    updateSettings({ m3ePalette: e.target.value }, `已切換 M3E ${labels[e.target.value] || e.target.value} 色系`);
  });
  document.getElementById('set-currency')?.addEventListener('change', e => {
    updateSettings({ currency: e.target.value }, '已切換幣別');
  });
  document.getElementById('set-display-mode')?.addEventListener('change', e => {
    updateSettings({ displayMode: e.target.value }, '已切換金額格式');
  });
  document.getElementById('set-promo')?.addEventListener('change', e => {
    updateSettings({ useHistoricalPromoPricing: e.target.checked }, '已更新計價規則');
  });
  document.getElementById('btn-save-fx')?.addEventListener('click', () => {
    const cur = state.data?.settings?.currency || 'TWD';
    const val = Number(document.getElementById('set-fx-rate')?.value);
    if (!Number.isFinite(val) || val <= 0) return showToast('請輸入有效匯率');
    updateSettings({ fxRates: { [cur]: val } }, `已更新 ${cur} 匯率為 ${val}`);
  });
  document.getElementById('btn-refresh-fx')?.addEventListener('click', () => refreshFx());
  document.getElementById('btn-reset-rates')?.addEventListener('click', () => {
    updateSettings({ resetCustomRates: true }, '已還原所有預設模型單價');
  });
  for (const btn of document.querySelectorAll('[data-save-rate]')) {
    btn.addEventListener('click', () => {
      const key = btn.getAttribute('data-save-rate');
      const row = document.querySelector(`[data-rate-row="${CSS.escape(key)}"]`);
      if (!row) return;
      const input = Number(row.querySelector('[data-field="input"]')?.value);
      const cache = Number(row.querySelector('[data-field="cache"]')?.value);
      const output = Number(row.querySelector('[data-field="output"]')?.value);
      if (![input, cache, output].every(n => Number.isFinite(n) && n >= 0)) {
        return showToast('請輸入有效非負數字');
      }
      updateSettings({ customRates: { [key]: { input, cache, output } } }, `已更新 ${key} 單價`);
    });
  }
}

// Initial hydrate (instant for sidebar overview; project-scoped fetch for aux pane)
(async () => {
  await initWorkspaceUris();
  if (SURFACE === 'sidebar' && window.__INITIAL_DASHBOARD__) {
    state.data = window.__INITIAL_DASHBOARD__;
    state.loading = false;
    if (!state.projectsInitialized && Array.isArray(state.data.projects)) {
      state.projectsInitialized = true;
      for (const p of state.data.projects.slice(0, 3)) {
        state.expandedProjects.add(p.projectId);
      }
    }
    syncAutoRefreshTimer();
    render();
    void loadDashboard({ force: false, silent: true });
  } else {
    void loadDashboard({ force: false });
  }
})();
})();
