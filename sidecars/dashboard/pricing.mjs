import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// USD per 1,000,000 tokens (Output includes thinking tokens).
export const DEFAULT_RATES = {
  'gemini-4-carbon': {
    label: 'Gemini 4 Carbon',
    input: 4.0,
    cache: 0.2,
    output: 20.0,
    promoUntil: '2026-12-01',
    promo: { input: 2.0, cache: 0.1, output: 10.0 },
    note: '2026-12-01 前為預覽優惠價 ($2/$0.1/$10)，之後為標準價 ($4/$0.2/$20)'
  },
  'gemini-4-argon': {
    label: 'Gemini 4 Argon',
    input: 4.0,
    cache: 0.2,
    output: 20.0,
    promoUntil: '2026-12-01',
    promo: { input: 2.0, cache: 0.1, output: 10.0 },
    note: '2026-12-01 前為預覽優惠價 ($2/$0.1/$10)，之後為標準價 ($4/$0.2/$20)'
  },
  'gemini-4-neon': {
    label: 'Gemini 4 Neon',
    input: 3.0,
    cache: 0.15,
    output: 15.0,
    note: 'Google AI Studio 標準參考價'
  },
  'gemini-4-hydrogen': {
    label: 'Gemini 4 Hydrogen',
    input: 1.5,
    cache: 0.075,
    output: 7.5,
    note: 'Google AI Studio 標準參考價'
  },
  'gemini-3.1-pro': {
    label: 'Gemini 3.1 Pro',
    input: 2.0,
    cache: 0.2,
    output: 12.0,
    note: 'Gemini Pro 級別參考價'
  },
  'gemini-3.8-flash': {
    label: 'Gemini 3.8 Flash',
    input: 0.3,
    cache: 0.03,
    output: 2.5,
    note: 'Gemini Flash 級別參考價 (含思考輸出)'
  },
  'gemini-3.7-flash': {
    label: 'Gemini 3.7 Flash',
    input: 0.3,
    cache: 0.03,
    output: 2.5,
    note: 'Gemini Flash 級別參考價 (含思考輸出)'
  },
  'gemini-3.6-flash': {
    label: 'Gemini 3.6 Flash',
    input: 0.3,
    cache: 0.03,
    output: 2.5,
    note: 'Gemini Flash 級別參考價 (含思考輸出)'
  },
  'gemini-3.5-flash': {
    label: 'Gemini 3.5 Flash',
    input: 0.15,
    cache: 0.015,
    output: 1.25,
    note: 'Gemini 3.5 Flash 參考價'
  },
  'claude-opus-5-5': {
    label: 'Claude Opus 5.5',
    input: 4.0,
    cache: 0.2,
    output: 20.0,
    note: 'Vertex Partner 標準參考價'
  },
  'claude-sonnet-5-5': {
    label: 'Claude Sonnet 5.5',
    input: 2.0,
    cache: 0.1,
    output: 10.0,
    note: 'Vertex Partner 標準參考價'
  },
  'claude-opus-4-6': {
    label: 'Claude Opus 4.6',
    input: 5.0,
    cache: 0.5,
    output: 25.0,
    note: 'Anthropic / Vertex 標準參考價'
  },
  'claude-sonnet-4-6': {
    label: 'Claude Sonnet 4.6',
    input: 3.0,
    cache: 0.3,
    output: 15.0,
    note: 'Anthropic / Vertex 標準參考價'
  },
  'gpt-oss-120b': {
    label: 'GPT-OSS 120B',
    input: 0.6,
    cache: 0.06,
    output: 2.4,
    note: '開源模型參考估算價'
  }
};

export const DEFAULT_SETTINGS = {
  currency: 'TWD',
  displayMode: 'dual', // 'dual' | 'local' | 'usd'
  uiTheme: 'm3e', // 'm3e' | 'default'
  m3ePalette: 'blue', // 'blue' | 'green' | 'violet'
  fxRates: {
    TWD: 32.5,
    USD: 1,
    HKD: 7.78,
    CNY: 7.24
  },
  fxUpdatedAtMs: null,
  useHistoricalPromoPricing: true,
  autoRefresh: true,
  includeSubagents: true,
  customRates: {},
  layoutOrder: {
    mainBlocks: ['bgTasks', 'liveTask', 'env', 'activeBanner', 'tabsArea'],
    kpiCards: ['allTime', 'today', 'thisWeek', 'thisMonth', 'thisYear'],
    overviewSections: ['kpiGrid', 'savingsBar', 'trend', 'projectsModels', 'recentTasks']
  }
};

function normalizeLayoutOrder(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const out = {};
  for (const [group, defArr] of Object.entries(DEFAULT_SETTINGS.layoutOrder)) {
    const allowed = new Set(defArr);
    const seen = new Set();
    const cleaned = [];
    if (Array.isArray(src[group])) {
      for (const id of src[group]) {
        if (typeof id === 'string' && allowed.has(id) && !seen.has(id)) {
          seen.add(id);
          cleaned.push(id);
        }
      }
    }
    for (const id of defArr) {
      if (!seen.has(id)) cleaned.push(id);
    }
    out[group] = cleaned;
  }
  return out;
}

export const CURRENCY_META = {
  TWD: { symbol: 'NT$', label: '新台幣 (TWD)', decimals: 2 },
  USD: { symbol: '$', label: '美元 (USD)', decimals: 4 },
  HKD: { symbol: 'HK$', label: '港幣 (HKD)', decimals: 2 },
  CNY: { symbol: '¥', label: '人民幣 (CNY)', decimals: 2 }
};

export function normalizeModel(rawLabel = '', role = '') {
  const raw = String(rawLabel || '').trim();
  if (!raw) return { modelKey: 'unknown', modelLabel: '未知模型' };

  const lower = raw.toLowerCase();

  // Orchestrator aliases
  if (/orchestrator/i.test(raw)) {
    if (role === 'execution' && /^orchestrator\b/i.test(raw)) {
      return { modelKey: 'gemini-4-hydrogen', modelLabel: 'Gemini 4 Hydrogen' };
    }
    const claude = lower.match(/claude[\s-]*(opus|sonnet|haiku|fable)[\s-]*(\d+)[.-](\d+)/);
    if (claude) {
      const fam = claude[1][0].toUpperCase() + claude[1].slice(1);
      return {
        modelKey: `claude-${claude[1]}-${claude[2]}-${claude[3]}`,
        modelLabel: `Claude ${fam} ${claude[2]}.${claude[3]}`
      };
    }
    if (/hydrogen/.test(lower)) return { modelKey: 'gemini-4-hydrogen', modelLabel: 'Gemini 4 Hydrogen' };
    if (/neon/.test(lower)) return { modelKey: 'gemini-4-neon', modelLabel: 'Gemini 4 Neon' };
    if (/argon/.test(lower)) return { modelKey: 'gemini-4-argon', modelLabel: 'Gemini 4 Argon' };
    if (/carbon/.test(lower)) return { modelKey: 'gemini-4-carbon', modelLabel: 'Gemini 4 Carbon' };
    return role === 'execution'
      ? { modelKey: 'gemini-4-hydrogen', modelLabel: 'Gemini 4 Hydrogen' }
      : { modelKey: 'gemini-4-carbon', modelLabel: 'Gemini 4 Carbon' };
  }

  // Gemini 4 families (Argon, Carbon, Neon, Hydrogen)
  const g4 = lower.match(/gemini[\s-]*4[\s-]*(carbon|argon|neon|hydrogen)/);
  if (g4) {
    const fam = g4[1];
    const cap = fam[0].toUpperCase() + fam.slice(1);
    return { modelKey: `gemini-4-${fam}`, modelLabel: `Gemini 4 ${cap}` };
  }

  // Gemini versioned Pro / Flash (e.g. Gemini 3.1 Pro, Gemini 3.8 Flash, gemini-3.6-flash-tiered, gemini-3.8-flash-n)
  const gVer = lower.match(/gemini[\s-]*(\d+(?:\.\d+)?)[\s-]*(pro|flash)/);
  if (gVer) {
    const ver = gVer[1];
    const tier = gVer[2];
    const cap = tier[0].toUpperCase() + tier.slice(1);
    return { modelKey: `gemini-${ver}-${tier}`, modelLabel: `Gemini ${ver} ${cap}` };
  }

  // Claude families (e.g. Claude Opus 4.6 (Thinking), claude-opus-5-5-medium)
  const claude = lower.match(/claude[\s-]*(opus|sonnet|haiku|fable)[\s-]*(\d+)[.-](\d+)/);
  if (claude) {
    const fam = claude[1];
    const cap = fam[0].toUpperCase() + fam.slice(1);
    return {
      modelKey: `claude-${fam}-${claude[2]}-${claude[3]}`,
      modelLabel: `Claude ${cap} ${claude[2]}.${claude[3]}`
    };
  }

  // GPT-OSS 120B
  if (/gpt[\s-]*oss[\s-]*120b/.test(lower)) {
    return { modelKey: 'gpt-oss-120b', modelLabel: 'GPT-OSS 120B' };
  }

  // Generic cleanup
  const stripped = raw
    .replace(/\([^)]*\)/g, '')
    .replace(/-(?:low|medium|high|xhigh|extra-high|max|minimal|thinking|trial|tiered|n)$/i, '')
    .trim();
  const slug = stripped.toLowerCase().replace(/[^a-z0-9.]+/g, '-').replace(/^-|-$/g, '') || 'unknown';
  return { modelKey: slug, modelLabel: stripped || raw };
}

function fallbackFamilyRate(modelKey) {
  if (/^gemini-.*flash/.test(modelKey)) return { input: 0.3, cache: 0.03, output: 2.5, isFallback: true };
  if (/^gemini-.*pro/.test(modelKey)) return { input: 2.0, cache: 0.2, output: 12.0, isFallback: true };
  if (/^gemini-4-/.test(modelKey)) return { input: 3.0, cache: 0.15, output: 15.0, isFallback: true };
  if (/^claude-opus/.test(modelKey)) return { input: 4.0, cache: 0.2, output: 20.0, isFallback: true };
  if (/^claude-sonnet/.test(modelKey)) return { input: 2.0, cache: 0.1, output: 10.0, isFallback: true };
  if (/^claude-haiku/.test(modelKey)) return { input: 1.0, cache: 0.1, output: 5.0, isFallback: true };
  return null;
}

export function resolveRate(modelKey, settings = DEFAULT_SETTINGS, timestampMs = null) {
  const custom = settings?.customRates?.[modelKey];
  if (
    custom &&
    Number.isFinite(Number(custom.input)) &&
    Number.isFinite(Number(custom.cache)) &&
    Number.isFinite(Number(custom.output))
  ) {
    return {
      input: Number(custom.input),
      cache: Number(custom.cache),
      output: Number(custom.output),
      isCustom: true,
      isPromo: false,
      isFallback: false
    };
  }

  const base = DEFAULT_RATES[modelKey];
  if (base) {
    const usePromo = settings?.useHistoricalPromoPricing !== false;
    if (usePromo && base.promoUntil && base.promo && Number.isFinite(timestampMs)) {
      const dateStr = new Date(timestampMs).toISOString().slice(0, 10);
      if (dateStr < base.promoUntil) {
        return {
          input: base.promo.input,
          cache: base.promo.cache,
          output: base.promo.output,
          isCustom: false,
          isPromo: true,
          isFallback: false
        };
      }
    }
    return {
      input: base.input,
      cache: base.cache,
      output: base.output,
      isCustom: false,
      isPromo: false,
      isFallback: false
    };
  }

  const family = fallbackFamilyRate(modelKey);
  if (family) {
    return { ...family, isCustom: false, isPromo: false };
  }

  return null;
}

export function estimateRequestCost(req, settings = DEFAULT_SETTINGS) {
  const rate = resolveRate(req.modelKey, settings, req.timestampMs);
  const inputTokens = Math.max(0, Number(req.inputTokens) || 0);
  const cacheReadTokens = Math.max(0, Number(req.cacheReadTokens) || 0);
  const outputTokens = Math.max(0, Number(req.outputTokens) || 0);
  if (!rate) {
    return { costUsd: 0, uncachedCostUsd: 0, savingsUsd: 0, priced: false, rate: null };
  }
  const costUsd = (inputTokens * rate.input + cacheReadTokens * rate.cache + outputTokens * rate.output) / 1e6;
  const uncachedCostUsd = ((inputTokens + cacheReadTokens) * rate.input + outputTokens * rate.output) / 1e6;
  const savingsUsd = Math.max(0, uncachedCostUsd - costUsd);
  return { costUsd, uncachedCostUsd, savingsUsd, priced: true, rate };
}

export function loadSettings(pluginDataDir) {
  const settingsPath = join(pluginDataDir, 'settings.json');
  try {
    if (existsSync(settingsPath)) {
      const parsed = JSON.parse(readFileSync(settingsPath, 'utf8'));
      return {
        ...DEFAULT_SETTINGS,
        ...parsed,
        fxRates: { ...DEFAULT_SETTINGS.fxRates, ...(parsed.fxRates || {}) },
        customRates: { ...(parsed.customRates || {}) },
        layoutOrder: normalizeLayoutOrder(parsed.layoutOrder)
      };
    }
  } catch { /* fall back to defaults */ }
  return {
    ...DEFAULT_SETTINGS,
    fxRates: { ...DEFAULT_SETTINGS.fxRates },
    customRates: {},
    layoutOrder: normalizeLayoutOrder()
  };
}

export function saveSettings(pluginDataDir, patch = {}) {
  const current = loadSettings(pluginDataDir);
  const next = {
    ...current,
    ...(patch.currency && CURRENCY_META[patch.currency] ? { currency: patch.currency } : {}),
    ...(patch.displayMode && ['dual', 'local', 'usd'].includes(patch.displayMode) ? { displayMode: patch.displayMode } : {}),
    ...(patch.uiTheme && ['m3e', 'default'].includes(patch.uiTheme) ? { uiTheme: patch.uiTheme } : {}),
    ...(patch.m3ePalette && ['blue', 'green', 'violet'].includes(patch.m3ePalette) ? { m3ePalette: patch.m3ePalette } : {}),
    ...(typeof patch.useHistoricalPromoPricing === 'boolean' ? { useHistoricalPromoPricing: patch.useHistoricalPromoPricing } : {}),
    ...(typeof patch.autoRefresh === 'boolean' ? { autoRefresh: patch.autoRefresh } : {}),
    ...(typeof patch.includeSubagents === 'boolean' ? { includeSubagents: patch.includeSubagents } : {}),
    ...(patch.fxUpdatedAtMs !== undefined ? { fxUpdatedAtMs: patch.fxUpdatedAtMs } : {}),
    fxRates: { ...current.fxRates },
    customRates: { ...current.customRates },
    layoutOrder: patch.resetLayoutOrder === true
      ? normalizeLayoutOrder()
      : patch.layoutOrder && typeof patch.layoutOrder === 'object'
        ? normalizeLayoutOrder({ ...current.layoutOrder, ...patch.layoutOrder })
        : normalizeLayoutOrder(current.layoutOrder)
  };

  if (patch.fxRates && typeof patch.fxRates === 'object') {
    for (const [code, val] of Object.entries(patch.fxRates)) {
      const num = Number(val);
      if (CURRENCY_META[code] && Number.isFinite(num) && num > 0 && num < 10000) {
        next.fxRates[code] = num;
      }
    }
  }

  if (patch.resetCustomRates === true) {
    next.customRates = {};
  } else if (patch.customRates && typeof patch.customRates === 'object') {
    for (const [modelKey, rateObj] of Object.entries(patch.customRates)) {
      if (rateObj === null) {
        delete next.customRates[modelKey];
      } else if (rateObj && typeof rateObj === 'object') {
        const input = Number(rateObj.input);
        const cache = Number(rateObj.cache);
        const output = Number(rateObj.output);
        if ([input, cache, output].every(n => Number.isFinite(n) && n >= 0 && n <= 10000)) {
          next.customRates[modelKey] = { input, cache, output };
        }
      }
    }
  }

  mkdirSync(pluginDataDir, { recursive: true });
  writeFileSync(join(pluginDataDir, 'settings.json'), JSON.stringify(next, null, 2), 'utf8');
  return next;
}

export async function refreshFxRates(pluginDataDir) {
  const res = await fetch('https://open.er-api.com/v6/latest/USD', {
    signal: AbortSignal.timeout(6000)
  });
  if (!res.ok) throw new Error(`匯率查詢失敗 (HTTP ${res.status})`);
  const data = await res.json();
  const rates = data?.rates || {};
  const patchRates = {};
  for (const code of ['TWD', 'HKD', 'CNY']) {
    const val = Number(rates[code]);
    if (Number.isFinite(val) && val > 0 && val < 500) {
      patchRates[code] = Number(val.toFixed(3));
    }
  }
  if (!Object.keys(patchRates).length) throw new Error('未取得有效匯率資料');
  return saveSettings(pluginDataDir, { fxRates: patchRates, fxUpdatedAtMs: Date.now() });
}
