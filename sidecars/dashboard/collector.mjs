import { createRequire } from 'node:module';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import { fields, first, milliseconds, nested, string } from './protobuf.mjs';
import { DEFAULT_RATES, estimateRequestCost, loadSettings, normalizeModel, resolveRate, saveSettings } from './pricing.mjs';

let DatabaseSync;
try {
  ({ DatabaseSync } =
    process.getBuiltinModule?.('node:sqlite') ||
    createRequire(import.meta.url)('node:sqlite'));
} catch {
  DatabaseSync = null;
}

const KNOWN_MODEL_ENUMS = new Map([
  [342, 'GPT-OSS 120B (Medium)'],
  [1016, 'Gemini 3.1 Pro (High)'],
  [1026, 'Claude Opus 4.6 (Thinking)'],
  [1035, 'Claude Sonnet 4.6 (Thinking)'],
  [1071, 'Gemini 3.6 Flash (High)'],
  [1132, 'Gemini 3.5 Flash (High)'],
  [1298, 'Gemini 3.7 Flash'],
  [1318, 'Gemini 3.8 Flash'],
  [1319, 'Gemini 3.8 Flash (Medium)'],
  [1320, 'Gemini 3.8 Flash'],
  [1401, 'Claude Opus 5.5 (Medium)'],
  [1402, 'Claude Opus 5.5 (High)'],
  [1417, 'Gemini 4 Argon (High)'],
  [1418, 'Gemini 4 Argon (Medium)'],
  [1419, 'Gemini 4 Argon (Low)'],
  [1427, 'Gemini 4 Carbon (High)'],
  [1437, 'Gemini 4 Carbon (Medium)'],
  [1525, 'Gemini 4 Hydrogen (High)'],
  [1526, 'Gemini 4 Hydrogen (Medium)'],
  [1528, 'Gemini 4 Hydrogen (XHigh)'],
  [1530, 'Gemini 4 Hydrogen (High)'],
  [1532, 'Gemini 4 Neon (High)'],
  [1533, 'Gemini 4 Neon (Medium)'],
  [1535, 'Gemini 4 Neon (XHigh)'],
  [1537, 'Orchestrator (Neon)'],
  [1668, 'Orchestrator (Argon)'],
  [1669, 'Gemini 4 Hydrogen (Orchestrator)']
]);

const DB_CACHE_VERSION = 4;
const DB_CACHE_FILE = 'db-cache-v4.json.gz';
const CONV_META_FILE = 'conv-meta-v1.json';
const IMPORTED_HISTORY_FILE = 'imported-history-v1.json.gz';
const ACTIVE_DB_AGE_MS = 24 * 60 * 60 * 1000;

const memDbCache = new Map();
const liveDbContextCache = new Map();
let diskDbCacheLoaded = false;

export function getPaths() {
  const home = homedir();
  const appDataDir = process.env.ANTIGRAVITY_APP_DATA_DIR || join(home, '.gemini', 'antigravity');
  const geminiConfigDir = join(home, '.gemini', 'config');
  const pluginDataDir = join(appDataDir, 'plugin_data', 'usage-dashboard');
  return { home, appDataDir, geminiConfigDir, pluginDataDir };
}

function normalizeUriPath(uri) {
  if (!uri || typeof uri !== 'string') return '';
  let decoded = uri;
  try { decoded = decodeURIComponent(uri); } catch {}
  decoded = decoded.replace(/^file:\/\/\//i, '').replace(/^file:\/\//i, '');
  decoded = decoded.replace(/\\/g, '/').replace(/\/+$/, '');
  if (process.platform === 'win32') {
    decoded = decoded.replace(/^\/([a-zA-Z]:)/, '$1').toLowerCase();
  }
  return decoded;
}

function prettyPathFromUri(uri) {
  if (!uri || typeof uri !== 'string') return '';
  let decoded = uri;
  try { decoded = decodeURIComponent(uri); } catch {}
  decoded = decoded.replace(/^file:\/\/\//i, '').replace(/^file:\/\//i, '');
  if (process.platform === 'win32') {
    decoded = decoded.replace(/^\/([a-zA-Z]:)/, '$1').replace(/\//g, '\\');
  }
  return decoded;
}

function databaseStamp(dbPath) {
  return [dbPath, `${dbPath}-wal`]
    .map(p => {
      try {
        const s = statSync(p);
        return `${s.mtimeMs}:${s.size}:${s.ctimeMs}`;
      } catch {
        return '';
      }
    })
    .join('|');
}

function isSqliteLockError(error) {
  return (
    [5, 6].includes(error?.errcode & 0xff) ||
    /SQLITE_(?:BUSY|LOCKED)/.test(error?.code || '') ||
    /database (?:table |schema )?is (?:busy|locked)/i.test(error?.message || '')
  );
}

function isSqliteReadonlyWalError(error) {
  return /readonly database|unable to open database file|SQLITE_(?:READONLY|CANTOPEN)/i.test(
    `${error?.code || ''} ${error?.message || ''}`
  );
}

function openReadOnly(pathOrUri) {
  const delays = [0, 20, 50];
  for (const delay of delays) {
    if (delay) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
    try {
      return new DatabaseSync(pathOrUri, { readOnly: true });
    } catch (error) {
      if (!isSqliteLockError(error) || delay === delays.at(-1)) throw error;
    }
  }
  return null;
}

function readFirstTranscriptInfo(appDataDir, conversationId) {
  const txPath = join(appDataDir, 'brain', conversationId, '.system_generated', 'logs', 'transcript.jsonl');
  if (!existsSync(txPath)) return { firstStepIndex: null, title: '' };
  let fd;
  try {
    fd = openSync(txPath, 'r');
    const buf = Buffer.alloc(16384);
    const n = readSync(fd, buf, 0, buf.length, 0);
    if (n <= 0) return { firstStepIndex: null, title: '' };
    const lines = buf.subarray(0, n).toString('utf8').split('\n').filter(Boolean);
    let firstStepIndex = null;
    let title = '';
    for (let i = 0; i < lines.length; i++) {
      try {
        const parsed = JSON.parse(lines[i]);
        if (i === 0 && Number.isInteger(parsed?.step_index) && parsed.step_index >= 0) {
          firstStepIndex = parsed.step_index;
        }
        if (!title && parsed?.type === 'USER_INPUT' && typeof parsed.content === 'string') {
          const inner = parsed.content.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/)?.[1] || parsed.content;
          title = inner.trim().split('\n')[0].slice(0, 72);
        }
        if (firstStepIndex !== null && title) break;
      } catch { /* partial last line */ }
    }
    return { firstStepIndex, title };
  } catch {
    return { firstStepIndex: null, title: '' };
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }
}

function decodeGeneration(bytes) {
  const generation = fields(bytes);
  const chat = nested(generation, 1);
  const plannerConfig = nested(generation, 3);
  const planExecute = nested(plannerConfig, 60);
  const usage = nested(chat, 4);
  const start = nested(chat, 9);
  const context = nested(start, 10);
  const breakdown = nested(context, 3);
  const modelEnum = first(chat, 3, 0) || null;
  const executionModelEnum = first(planExecute, 1, 0) || null;

  const stepIndices = (generation.get(2) || []).flatMap(value => {
    if (typeof value === 'number') return [value];
    const indices = [];
    let index = 0;
    let shift = 0;
    for (const byte of value) {
      index |= (byte & 127) << shift;
      if (byte & 128) shift += 7;
      else {
        indices.push(index);
        index = 0;
        shift = 0;
      }
    }
    return indices;
  });

  let requestId = '';
  for (const entryBytes of chat.get(20) || []) {
    try {
      const entry = fields(entryBytes);
      if (string(entry, 1) === 'request_id') {
        requestId = string(entry, 2);
        break;
      }
    } catch {}
  }

  const inputTokens = Math.max(0, first(usage, 2, 0) || 0);
  const cacheReadTokens = Math.max(0, first(usage, 5, 0) || 0);
  const outputTokens = Math.max(0, first(usage, 3, 0) || 0);
  const thinkingTokens = Math.max(0, first(usage, 9, 0) || 0);
  const responseTokens = Math.max(0, first(usage, 10, 0) || 0);
  const providerInputTokens = usage.has(2) || usage.has(5) ? inputTokens + cacheReadTokens : null;

  const maxTokens = first(context, 4, 0) || 0;
  let contextObj = null;
  if (maxTokens > 0) {
    const categories = (breakdown.get(1) || []).map((gBytes, idx) => {
      const g = fields(gBytes);
      const children = (g.get(5) || []).map(cBytes => {
        const c = fields(cBytes);
        return { label: string(c, 1), tokens: Math.max(0, first(c, 3, 0) || 0) };
      });
      return {
        key: `group-${idx}`,
        label: string(g, 1),
        tokens: Math.max(0, first(g, 4, 0) || 0),
        children
      };
    });
    contextObj = {
      usedTokens: Math.max(0, first(context, 1, 0) || 0),
      maxTokens,
      categories
    };
  }

  return {
    executionId: string(generation, 4),
    error: string(generation, 5),
    stepIndices,
    modelName: string(chat, 21) || string(chat, 19),
    modelEnum,
    executionModelEnum,
    role: executionModelEnum ? (modelEnum === executionModelEnum ? 'execution' : 'planner') : '',
    providerInputTokens,
    inputTokens,
    cacheReadTokens,
    outputTokens,
    thinkingTokens,
    responseTokens,
    requestId,
    context: contextObj
  };
}

function classifyCheckpoint(stepPayload, { status = null, hasStatus = false, hasPayload = true } = {}) {
  if (!hasPayload) return { isCompaction: !hasStatus || status === 3 || status === 5 };
  if (stepPayload && stepPayload.length) {
    try {
      const cp = nested(fields(stepPayload), 30);
      if (cp.size) return { isCompaction: Boolean(string(cp, 5)) };
    } catch {
      return { isCompaction: false };
    }
  }
  return { isCompaction: Boolean(hasStatus && status === 5) };
}

function shortModelDisplay(rawName = '') {
  const s = String(rawName || '').trim();
  if (!s) return '未知模型';
  const orchMatch = s.match(/Orchestrator\s*\(([^)]+)\)/i);
  if (orchMatch) return orchMatch[1].trim();
  const gMatch = s.match(/Gemini\s+[\d.]+\s+([A-Za-z]+(?:\s+Flash|\s+Pro)?)/i);
  if (gMatch) return gMatch[1].trim();
  return s.replace(/\s*\((?:Planner|Orchestrator|XHigh|Thinking|Preview)\)/gi, '').trim();
}

const CONTEXT_CATEGORY_META = {
  'Chat Messages': { key: 'messages', label: '訊息', color: 'orange' },
  'System Prompt': { key: 'system_prompt', label: '系統提示', color: 'gray' },
  Skills: { key: 'skills', label: 'Skills', color: 'amber' },
  Rules: { key: 'rules', label: '規則 (Rules)', color: 'violet' },
  Subagents: { key: 'subagents', label: '子代理說明', color: 'cyan' },
  Plugins: { key: 'plugins', label: '外掛清單', color: 'slate' },
  'Mcp Tools': { key: 'mcp_instructions', label: 'MCP 伺服器指示', color: 'slate' },
  'MCP 工具': { key: 'mcp_tools', label: 'MCP 工具', color: 'blue' },
  '系統工具': { key: 'sys_tools', label: '系統工具', color: 'green' }
};

function buildCategoryBreakdown(rawCats = [], usedTokens = 0, maxTokens = null, usedPercent = null) {
  const flatGroups = (rawCats || [])
    .flatMap(group => {
      const kids = Array.isArray(group.children) ? group.children.filter(ch => (ch?.tokens || 0) > 0) : [];
      if (group.label === 'System Prompt') {
        const skills = kids.find(ch => ch.label === 'skills');
        const otherKids = kids.filter(ch => ch.label !== 'skills');
        if (skills && skills.tokens > 0) {
          return [
            { label: group.label, tokens: Math.max(0, group.tokens - skills.tokens), children: otherKids },
            { label: 'Skills', tokens: skills.tokens, children: [] }
          ];
        }
        return [{ label: group.label, tokens: group.tokens, children: kids }];
      }
      if (group.label === 'Tools' && kids.length) {
        const isMcp = name => /^(?:mcp_|call_mcp_tool$|list_resources$|read_resource$)/i.test(String(name || ''));
        const mcpKids = kids.filter(ch => isMcp(ch.label));
        const sysKids = kids.filter(ch => !isMcp(ch.label));
        const mcpSum = mcpKids.reduce((s, ch) => s + ch.tokens, 0);
        const sysSum = sysKids.reduce((s, ch) => s + ch.tokens, 0);
        const totalKidSum = mcpSum + sysSum;
        const out = [];
        if (mcpKids.length) {
          const mcpTokens = totalKidSum > 0 ? Math.round((group.tokens * mcpSum) / totalKidSum) : mcpSum;
          out.push({ label: 'MCP 工具', tokens: mcpTokens, children: mcpKids });
        }
        if (sysKids.length) {
          const sysTokens = totalKidSum > 0 ? Math.round((group.tokens * sysSum) / totalKidSum) : sysSum;
          out.push({ label: '系統工具', tokens: sysTokens, children: sysKids });
        }
        if (out.length) return out;
      }
      return [{ label: group.label === 'Tools' ? '系統工具' : group.label, tokens: group.tokens, children: kids }];
    })
    .filter(g => g.tokens > 0);

  const groupTotal = flatGroups.reduce((s, g) => s + g.tokens, 0);
  const categories = flatGroups.map(g => {
    const tokens = groupTotal > 0 ? Math.round((usedTokens * g.tokens) / groupTotal) : g.tokens;
    const meta = CONTEXT_CATEGORY_META[g.label] || {
      key: g.label.toLowerCase().replace(/[^a-z0-9]+/g, '_'),
      label: g.label,
      color: 'slate'
    };
    const rawKids = g.children || [];
    const kidSum = rawKids.reduce((s, ch) => s + (ch.tokens || 0), 0);
    const scaledKids = rawKids
      .map(ch => ({
        label: String(ch.label || ''),
        tokens: kidSum > 0 ? Math.round((tokens * ch.tokens) / kidSum) : ch.tokens
      }))
      .sort((a, b) => b.tokens - a.tokens);
    return {
      key: meta.key,
      label: meta.label,
      color: meta.color,
      tokens,
      percent: maxTokens ? Number(((tokens / maxTokens) * 100).toFixed(1)) : null,
      childrenCount: rawKids.length,
      children: scaledKids.slice(0, 40)
    };
  });

  if (!categories.length && usedTokens > 0) {
    categories.push({ key: 'context', label: '對話上下文', color: 'blue', tokens: usedTokens, percent: usedPercent, childrenCount: 0, children: [] });
  }
  if (maxTokens && maxTokens > usedTokens) {
    const free = maxTokens - usedTokens;
    categories.push({
      key: 'free',
      label: '可用空間',
      color: 'free',
      tokens: free,
      percent: Number(((free / maxTokens) * 100).toFixed(1)),
      isFree: true,
      childrenCount: 0,
      children: []
    });
  }
  return categories;
}

function buildContextSnapshot(generations, checkpoints) {
  const valid = (generations || []).filter(
    g => (Number.isFinite(g.providerInputTokens) && g.providerInputTokens > 0) || (g.context?.usedTokens > 0)
  );
  if (!valid.length) {
    return {
      usedTokens: 0,
      maxTokens: null,
      usedPercent: null,
      peakTokens: 0,
      compactions: Array.isArray(checkpoints) ? checkpoints.filter(c => c.isCompaction).length : 0,
      compacted: false,
      currentModel: '',
      hasOrchestrator: false,
      modelContexts: [],
      categories: []
    };
  }

  let peakTokens = 0;
  let lastKnownMax = null;
  for (const g of valid) {
    const used = Number.isFinite(g.providerInputTokens) && g.providerInputTokens > 0
      ? g.providerInputTokens
      : g.context.usedTokens;
    if (used > peakTokens) peakTokens = used;
    if (g.context?.maxTokens > 0) lastKnownMax = g.context.maxTokens;
  }

  let latest = valid[valid.length - 1];
  let compacted = false;
  const compactionList = (checkpoints || []).filter(c => c.isCompaction);
  const lastCompaction = compactionList[compactionList.length - 1];
  const allStepIndices = generations.flatMap(g => g.stepIndices || []);
  const maxGenStep = allStepIndices.length ? Math.max(...allStepIndices) : -1;

  let usedTokens = Number.isFinite(latest.providerInputTokens) && latest.providerInputTokens > 0
    ? latest.providerInputTokens
    : latest.context?.usedTokens || 0;
  let rawCats = latest.context?.categories || [];

  if (lastCompaction && maxGenStep >= 0 && lastCompaction.stepIndex > maxGenStep) {
    compacted = true;
    const summaryTokens = Math.max(0, lastCompaction.summaryTokens || 0);
    const nonMsg = rawCats.filter(c => c.label !== 'Chat Messages');
    const nonMsgSum = nonMsg.reduce((s, c) => s + (c.tokens || 0), 0);
    if (rawCats.length) {
      rawCats = [...nonMsg, { key: 'messages', label: 'Chat Messages', tokens: summaryTokens, children: [] }];
      usedTokens = Math.max(summaryTokens, nonMsgSum + summaryTokens);
    } else if (summaryTokens > 0 && summaryTokens < usedTokens) {
      usedTokens = summaryTokens;
    }
  }

  const reportedMax = latest.context?.maxTokens > 0 ? latest.context.maxTokens : lastKnownMax;
  const maxTokens = reportedMax && reportedMax >= usedTokens ? reportedMax : reportedMax || null;
  const usedPercent = maxTokens ? Number(((usedTokens / maxTokens) * 100).toFixed(1)) : null;

  const categories = buildCategoryBreakdown(rawCats, usedTokens, maxTokens, usedPercent);

  let knownExecutionEnum = 0;
  for (const g of generations || []) {
    if (g.executionModelEnum) knownExecutionEnum = g.executionModelEnum;
  }

  const slotMap = new Map();
  let orderCounter = 0;
  for (const g of valid) {
    const used = Number.isFinite(g.providerInputTokens) && g.providerInputTokens > 0
      ? g.providerInputTokens
      : g.context?.usedTokens || 0;
    const max = g.context?.maxTokens > 0 ? g.context.maxTokens : lastKnownMax;
    const role = knownExecutionEnum ? (g.modelEnum === knownExecutionEnum ? 'execution' : 'planner') : (g.role || '');
    const key = `${g.modelEnum || g.modelName || 'unknown'}:${role}`;
    const prev = slotMap.get(key);
    const resolvedName = g.modelName || prev?.modelName || (g.modelEnum ? `Model ${g.modelEnum}` : '未知模型');
    const slotCats = Array.isArray(g.context?.categories) && g.context.categories.length
      ? g.context.categories
      : (prev?.rawCats || []);
    slotMap.set(key, {
      order: prev ? prev.order : orderCounter++,
      key,
      modelName: resolvedName,
      shortName: shortModelDisplay(resolvedName),
      role,
      usedTokens: used,
      maxTokens: max || prev?.maxTokens || null,
      rawCats: slotCats
    });
  }

  const latestRole = knownExecutionEnum ? (latest.modelEnum === knownExecutionEnum ? 'execution' : 'planner') : (latest.role || '');
  const latestKey = `${latest.modelEnum || latest.modelName || 'unknown'}:${latestRole}`;
  if (compacted && slotMap.has(latestKey)) {
    const slot = slotMap.get(latestKey);
    slot.usedTokens = usedTokens;
    slot.maxTokens = maxTokens;
    slot.rawCats = rawCats;
  }

  const modelContexts = [...slotMap.values()]
    .sort((a, b) => a.order - b.order)
    .map(slot => {
      const slotPct = slot.maxTokens ? Number(((slot.usedTokens / slot.maxTokens) * 100).toFixed(1)) : null;
      return {
        key: slot.key,
        modelName: slot.modelName,
        shortName: slot.shortName,
        role: slot.role,
        usedTokens: slot.usedTokens,
        maxTokens: slot.maxTokens,
        usedPercent: slotPct,
        isCurrent: slot.key === latestKey,
        categories: buildCategoryBreakdown(slot.rawCats, slot.usedTokens, slot.maxTokens, slotPct)
      };
    });
  const hasOrchestrator = Boolean(knownExecutionEnum || modelContexts.length > 1);

  return {
    usedTokens,
    maxTokens,
    usedPercent,
    peakTokens,
    compactions: compactionList.length,
    compacted,
    currentModel: latest.modelName || '',
    hasOrchestrator,
    modelContexts,
    categories
  };
}

function parseConversationDb(appDataDir, conversationId) {
  const dbPath = join(appDataDir, 'conversations', `${conversationId}.db`);
  if (!DatabaseSync || !existsSync(dbPath)) return null;

  let db;
  const statements = [];
  const rows = (sql, ...args) => {
    const stmt = db.prepare(sql);
    statements.push(stmt);
    return stmt.iterate(...args);
  };

  try {
    try {
      db = openReadOnly(dbPath);
      db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=1000;');
      db.prepare('PRAGMA schema_version').get();
    } catch (err) {
      try { db?.close(); } catch {}
      if (!isSqliteReadonlyWalError(err) || existsSync(`${dbPath}-wal`)) throw err;
      const uri = `${pathToFileURL(dbPath).href}?mode=ro&immutable=1`;
      db = openReadOnly(uri);
      db.exec('PRAGMA query_only=ON;');
    }

    const enumToName = new Map(KNOWN_MODEL_ENUMS);
    const generations = [];
    const coveredSteps = new Set();
    const coveredRequestIds = new Set();

    const hasGen = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='gen_metadata'").get();
    if (hasGen) {
      for (const row of rows('SELECT idx, data FROM gen_metadata ORDER BY idx')) {
        try {
          const g = { index: row.idx, ...decodeGeneration(row.data) };
          if (!g.modelName && g.modelEnum) g.modelName = enumToName.get(g.modelEnum) || '';
          if (g.modelEnum && g.modelName) enumToName.set(g.modelEnum, g.modelName);
          generations.push(g);
          for (const si of g.stepIndices) coveredSteps.add(si);
          if (g.requestId) coveredRequestIds.add(g.requestId);
        } catch {}
      }
    }

    const genModelsByStep = [];
    for (const g of generations) {
      const resolved = g.modelName || (g.modelEnum ? enumToName.get(g.modelEnum) || '' : '');
      if (!resolved) continue;
      const maxStep = g.stepIndices.length ? Math.max(...g.stepIndices) : -1;
      genModelsByStep.push({ step: maxStep, genIndex: g.index, modelName: resolved });
    }
    const resolvePrecedingModel = stepIdx => {
      let best = null;
      for (const item of genModelsByStep) {
        if (
          item.step >= 0 &&
          item.step < stepIdx &&
          (!best || item.step > best.step || (item.step === best.step && item.genIndex > best.genIndex))
        ) {
          best = item;
        }
      }
      return best?.modelName || genModelsByStep[0]?.modelName || '';
    };

    const times = new Map();
    const checkpoints = [];
    const checkpointRequests = [];
    const hasSteps = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='steps'").get();

    if (hasSteps) {
      db.exec('BEGIN');
      const cols = db.prepare('PRAGMA table_info(steps)').all().map(c => c.name);
      const hasStepType = cols.includes('step_type');
      const hasStatus = cols.includes('status');
      const hasPayload = cols.includes('step_payload');
      const stepSql = hasStepType
        ? `SELECT idx, step_type${hasStatus ? ', status' : ''}, metadata FROM steps ORDER BY idx`
        : 'SELECT idx, metadata FROM steps ORDER BY idx';

      const checkpointRows = [];
      for (const row of rows(stepSql)) {
        const isCheckpoint = Boolean(hasStepType && row.step_type === 23);
        let metaFields = null;
        let summaryTokens = 0;
        try {
          metaFields = fields(row.metadata);
          if (isCheckpoint) {
            const u = metaFields.has(9) ? nested(metaFields, 9) : nested(nested(metaFields, 28), 2);
            summaryTokens = Math.max(0, first(u, 10, 0) || first(u, 3, 0) || 0);
          }
          times.set(row.idx, {
            createdMs: milliseconds(first(metaFields, 1)),
            finishedMs: milliseconds(first(metaFields, 7)),
            completedMs: milliseconds(first(metaFields, 8)),
            startedMs: milliseconds(first(metaFields, 32))
          });
        } catch {}
        if (isCheckpoint) {
          checkpointRows.push({ idx: row.idx, status: hasStatus ? row.status : null, metaFields, summaryTokens });
        }
      }

      const payloadStmt = hasPayload && checkpointRows.length ? db.prepare('SELECT step_payload FROM steps WHERE idx = ?') : null;
      for (const row of checkpointRows) {
        let stepPayload = null;
        try { stepPayload = payloadStmt?.get(row.idx)?.step_payload ?? null; } catch {}
        const { isCompaction } = classifyCheckpoint(stepPayload, {
          status: row.status,
          hasStatus,
          hasPayload
        });
        checkpoints.push({ stepIndex: row.idx, summaryTokens: row.summaryTokens, isCompaction });

        const f = row.metaFields;
        if (!f || coveredSteps.has(row.idx)) continue;
        const usage9 = f.has(9) ? nested(f, 9) : null;
        const hasUsage9 = Boolean(
          usage9 && usage9.size && (first(usage9, 2, 0) > 0 || first(usage9, 3, 0) > 0 || first(usage9, 5, 0) > 0)
        );
        const usage = hasUsage9 ? usage9 : nested(nested(f, 28), 2);
        if (!usage || !usage.size) continue;
        const inputTokens = Math.max(0, first(usage, 2, 0) || 0);
        const outputTokens = Math.max(0, first(usage, 3, 0) || 0);
        const cacheReadTokens = Math.max(0, first(usage, 5, 0) || 0);
        if (inputTokens + outputTokens + cacheReadTokens <= 0) continue;
        const requestId = string(usage, 7) || string(usage, 11) || string(f, 35) || '';
        if (requestId && coveredRequestIds.has(requestId)) continue;
        const modelEnum = first(usage, 1, 0) || null;
        const t = times.get(row.idx) || {};
        const ts = Number.isFinite(t.createdMs)
          ? t.createdMs
          : Number.isFinite(t.startedMs)
            ? t.startedMs
            : Number.isFinite(t.completedMs)
              ? t.completedMs
              : null;
        checkpointRequests.push({
          stepIndex: row.idx,
          modelName:
            (modelEnum && enumToName.get(modelEnum)) ||
            resolvePrecedingModel(row.idx) ||
            (modelEnum ? `model-${modelEnum}` : ''),
          requestId,
          timestampMs: ts,
          inputTokens,
          cacheReadTokens,
          outputTokens,
          thinkingTokens: Math.max(0, first(usage, 9, 0) || 0),
          role: isCompaction ? 'compaction' : 'checkpoint'
        });
      }
      db.exec('COMMIT');
    }

    let workspaceUri = '';
    try {
      const hasMetaBlob = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='trajectory_metadata_blob'").get();
      if (hasMetaBlob) {
        const metaRow = db.prepare('SELECT data FROM trajectory_metadata_blob LIMIT 1').get();
        if (metaRow?.data) {
          const top = fields(metaRow.data);
          const ws = nested(top, 1);
          const candidates = [string(ws, 1), string(ws, 3), string(top, 7)];
          workspaceUri = candidates.find(u => typeof u === 'string' && u.startsWith('file://')) || '';
        }
      }
    } catch {}

    let parentCidFromDb = '';
    let forkedAfterStepIndex = null;
    try {
      const hasParentRefs = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='parent_references'").get();
      if (hasParentRefs) {
        for (const row of rows('SELECT data FROM parent_references ORDER BY idx')) {
          if (!row?.data) continue;
          const pf = fields(row.data);
          const pcid = string(pf, 6).trim();
          if (pcid && pcid !== conversationId) {
            parentCidFromDb = pcid;
            if (pf.has(2)) {
              const rawStep = first(pf, 2, -1);
              if (Number.isInteger(rawStep) && rawStep >= 0 && rawStep < 10_000_000) {
                forkedAfterStepIndex = forkedAfterStepIndex == null ? rawStep : Math.max(forkedAfterStepIndex, rawStep);
              }
            }
          }
        }
      }
    } catch {}

    const txInfo = readFirstTranscriptInfo(appDataDir, conversationId);
    let ownMinStepIndex = forkedAfterStepIndex != null ? forkedAfterStepIndex + 1 : 0;
    if (ownMinStepIndex === 0 && parentCidFromDb && Number.isInteger(txInfo.firstStepIndex) && txInfo.firstStepIndex > 0) {
      ownMinStepIndex = txInfo.firstStepIndex;
    }

    const dbStat = statSync(dbPath);
    const fallbackTs = dbStat.mtimeMs;

    const knownExecutionEnum = generations.find(g => g.executionModelEnum)?.executionModelEnum || null;
    const ownGens = ownMinStepIndex > 0
      ? generations.filter(g => g.stepIndices.length > 0 && Math.max(...g.stepIndices) >= ownMinStepIndex)
      : generations;

    const requests = [];
    for (const g of ownGens) {
      if (!(g.inputTokens + g.cacheReadTokens + g.outputTokens > 0)) continue;
      const stepTimes = g.stepIndices.map(si => times.get(si)?.createdMs).filter(Number.isFinite);
      const timestampMs = stepTimes.length ? Math.min(...stepTimes) : fallbackTs;
      const role = g.role || (knownExecutionEnum && g.modelEnum ? (knownExecutionEnum === g.modelEnum ? 'execution' : 'planner') : '');
      const { modelKey, modelLabel } = normalizeModel(g.modelName, role);
      requests.push({
        id: g.requestId || `${conversationId}:gen:${g.index}:${timestampMs}`,
        hasExplicitId: Boolean(g.requestId),
        conversationId,
        timestampMs,
        modelRaw: g.modelName,
        modelKey,
        modelLabel,
        role,
        inputTokens: g.inputTokens,
        cacheReadTokens: g.cacheReadTokens,
        outputTokens: g.outputTokens,
        thinkingTokens: g.thinkingTokens
      });
    }

    const ownCheckpoints = ownMinStepIndex > 0
      ? checkpointRequests.filter(cp => cp.stepIndex >= ownMinStepIndex)
      : checkpointRequests;

    for (const cp of ownCheckpoints) {
      const { modelKey, modelLabel } = normalizeModel(cp.modelName, cp.role);
      requests.push({
        id: cp.requestId || `${conversationId}:cp:${cp.stepIndex}`,
        hasExplicitId: Boolean(cp.requestId),
        conversationId,
        timestampMs: cp.timestampMs ?? fallbackTs,
        modelRaw: cp.modelName,
        modelKey,
        modelLabel,
        role: cp.role,
        inputTokens: cp.inputTokens,
        cacheReadTokens: cp.cacheReadTokens,
        outputTokens: cp.outputTokens,
        thinkingTokens: cp.thinkingTokens
      });
    }

    const context = buildContextSnapshot(generations, checkpoints);
    const { modelLabel: ctxModelLabel } = normalizeModel(context.currentModel);
    context.currentModelLabel = context.currentModel ? ctxModelLabel : '';

    return {
      conversationId,
      workspaceUri,
      parentCidFromDb,
      fallbackTitle: txInfo.title,
      dbMtimeMs: fallbackTs,
      context,
      requests
    };
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch {}
    statements.length = 0;
  }
}

function hydrateDbCache(pluginDataDir) {
  if (diskDbCacheLoaded) return;
  diskDbCacheLoaded = true;
  const cachePath = join(pluginDataDir, DB_CACHE_FILE);
  if (!existsSync(cachePath)) return;
  try {
    const parsed = JSON.parse(gunzipSync(readFileSync(cachePath)).toString('utf8'));
    if (parsed?.version !== DB_CACHE_VERSION || !parsed.entries) return;
    for (const [id, entry] of Object.entries(parsed.entries)) {
      if (entry && typeof entry.stamp === 'string' && entry.data) {
        memDbCache.set(id, entry);
      }
    }
  } catch {}
}

function persistDbCache(pluginDataDir) {
  const cachePath = join(pluginDataDir, DB_CACHE_FILE);
  let tmp = '';
  try {
    mkdirSync(pluginDataDir, { recursive: true });
    const entries = {};
    for (const [id, entry] of memDbCache.entries()) {
      entries[id] = entry;
    }
    const payload = gzipSync(Buffer.from(JSON.stringify({ version: DB_CACHE_VERSION, entries }), 'utf8'), { level: 1 });
    tmp = `${cachePath}.tmp-${process.pid}-${Date.now().toString(36)}`;
    writeFileSync(tmp, payload);
    renameSync(tmp, cachePath);
    tmp = '';
  } catch {
    if (tmp) {
      try { unlinkSync(tmp); } catch {}
    }
  }
}

function loadImportedHistory(pluginDataDir) {
  const p = join(pluginDataDir, IMPORTED_HISTORY_FILE);
  if (!existsSync(p)) return { projects: {}, convMeta: {}, conversations: {} };
  try {
    const parsed = JSON.parse(gunzipSync(readFileSync(p)).toString('utf8'));
    return {
      projects: parsed?.projects && typeof parsed.projects === 'object' ? parsed.projects : {},
      convMeta: parsed?.convMeta && typeof parsed.convMeta === 'object' ? parsed.convMeta : {},
      conversations: parsed?.conversations && typeof parsed.conversations === 'object' ? parsed.conversations : {}
    };
  } catch {
    return { projects: {}, convMeta: {}, conversations: {} };
  }
}

function saveImportedHistory(pluginDataDir, store) {
  const p = join(pluginDataDir, IMPORTED_HISTORY_FILE);
  let tmp = '';
  try {
    mkdirSync(pluginDataDir, { recursive: true });
    const payload = gzipSync(Buffer.from(JSON.stringify(store), 'utf8'), { level: 3 });
    tmp = `${p}.tmp-${process.pid}-${Date.now().toString(36)}`;
    writeFileSync(tmp, payload);
    renameSync(tmp, p);
    tmp = '';
  } catch {
    if (tmp) {
      try { unlinkSync(tmp); } catch {}
    }
  }
}

function readProjectsConfig(geminiConfigDir) {
  const projectsDir = join(geminiConfigDir, 'projects');
  const byId = new Map();
  const folderMatchers = [];

  if (existsSync(projectsDir)) {
    for (const file of readdirSync(projectsDir)) {
      if (!file.endsWith('.json')) continue;
      try {
        const data = JSON.parse(readFileSync(join(projectsDir, file), 'utf8'));
        const id = data.id || file.slice(0, -5);
        const uris = (data.projectResources?.resources || [])
          .map(r => r?.folderUri)
          .filter(Boolean);
        const primaryPath = uris[0] ? prettyPathFromUri(uris[0]) : '';
        const name = data.name || (primaryPath ? basename(primaryPath) : id);
        const isInternalSidecar = uris.length === 0 && name.includes('/');
        const proj = { id, name, path: primaryPath, uris, isInternalSidecar };
        byId.set(id, proj);
        for (const u of uris) {
          const norm = normalizeUriPath(u);
          if (norm) folderMatchers.push({ norm, id });
        }
      } catch {}
    }
  }

  // Sort longest path first for accurate prefix matching
  folderMatchers.sort((a, b) => b.norm.length - a.norm.length);
  return { byId, folderMatchers };
}

function loadConvMetaCache(pluginDataDir) {
  const p = join(pluginDataDir, CONV_META_FILE);
  try {
    if (existsSync(p)) return JSON.parse(readFileSync(p, 'utf8'));
  } catch {}
  return {};
}

function saveConvMetaCache(pluginDataDir, cacheObj) {
  try {
    mkdirSync(pluginDataDir, { recursive: true });
    writeFileSync(join(pluginDataDir, CONV_META_FILE), JSON.stringify(cacheObj), 'utf8');
  } catch {}
}

async function fetchConversationMetadata(allDbIds, activeDbIds, pluginDataDir) {
  const ls = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  const cached = loadConvMetaCache(pluginDataDir);
  const result = new Map(Object.entries(cached));
  if (!ls || !csrf) return result;

  const headers = {
    'Content-Type': 'application/json',
    'Connect-Protocol-Version': '1',
    'x-antigravity-csrf-token': csrf
  };

  let dirty = false;

  // 1. Fetch all top-level conversations via ListConversations
  try {
    let pageToken = '';
    for (let page = 0; page < 20; page++) {
      const res = await fetch(`http://${ls}/product.v1.ConversationService/ListConversations`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ pageSize: 100, includeArchived: true, ...(pageToken ? { pageToken } : {}) }),
        signal: AbortSignal.timeout(3000)
      });
      if (!res.ok) break;
      const data = await res.json();
      for (const c of data.conversations || []) {
        if (!c?.id) continue;
        const entry = {
          id: c.id,
          projectId: c.metadata?.projectId || '',
          parentConversationId: c.metadata?.parentConversationId || '',
          rootConversationId: c.metadata?.rootConversationId || c.id,
          createTimeMs: c.metadata?.createTime ? Date.parse(c.metadata.createTime) : null,
          title: c.annotations?.title || '',
          summary: c.state?.summary || '',
          runState: c.state?.runState || 'RUN_STATE_IDLE',
          updateTimeMs: c.state?.updateTime ? Date.parse(c.state.updateTime) : null,
          archived: Boolean(c.annotations?.archived),
          pinned: Boolean(c.annotations?.pinned)
        };
        result.set(c.id, entry);
        cached[c.id] = entry;
        dirty = true;
      }
      pageToken = data.nextPageToken || '';
      if (!pageToken) break;
    }
  } catch { /* offline or timeout */ }

  // 2. Fetch uncached or recently active child/subagent conversations via GetConversation
  const toFetch = allDbIds.filter(id => !result.has(id) || activeDbIds.has(id));
  const CONCURRENCY = 8;
  for (let i = 0; i < toFetch.length; i += CONCURRENCY) {
    const batch = toFetch.slice(i, i + CONCURRENCY);
    await Promise.all(
      batch.map(async id => {
        try {
          const res = await fetch(`http://${ls}/product.v1.ConversationService/GetConversation`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ conversationId: id }),
            signal: AbortSignal.timeout(2500)
          });
          if (!res.ok) return;
          const c = await res.json();
          if (!c?.id) return;
          const entry = {
            id: c.id,
            projectId: c.metadata?.projectId || '',
            parentConversationId: c.metadata?.parentConversationId || '',
            rootConversationId: c.metadata?.rootConversationId || c.id,
            createTimeMs: c.metadata?.createTime ? Date.parse(c.metadata.createTime) : null,
            title: c.annotations?.title || '',
            summary: c.state?.summary || '',
            runState: c.state?.runState || 'RUN_STATE_IDLE',
            updateTimeMs: c.state?.updateTime ? Date.parse(c.state.updateTime) : null,
            archived: Boolean(c.annotations?.archived),
            pinned: Boolean(c.annotations?.pinned)
          };
          result.set(c.id, entry);
          cached[c.id] = entry;
          dirty = true;
        } catch {}
      })
    );
  }

  if (dirty) saveConvMetaCache(pluginDataDir, cached);
  return result;
}

function localDateParts(ms, tzOffsetMinutes) {
  // tzOffsetMinutes follows JS Date.getTimezoneOffset() convention (e.g. UTC+8 => -480)
  const shifted = new Date(ms - tzOffsetMinutes * 60000);
  const year = shifted.getUTCFullYear();
  const month = shifted.getUTCMonth() + 1;
  const day = shifted.getUTCDate();
  const dow = shifted.getUTCDay(); // 0=Sun..6=Sat
  const pad2 = n => String(n).padStart(2, '0');
  const dayKey = `${year}-${pad2(month)}-${pad2(day)}`;
  const monthKey = `${year}-${pad2(month)}`;
  const yearKey = String(year);

  // Monday-start week
  const diffToMonday = dow === 0 ? 6 : dow - 1;
  const monday = new Date(Date.UTC(year, month - 1, day - diffToMonday));
  const sunday = new Date(Date.UTC(year, month - 1, day - diffToMonday + 6));
  const weekStart = `${monday.getUTCFullYear()}-${pad2(monday.getUTCMonth() + 1)}-${pad2(monday.getUTCDate())}`;
  const weekEnd = `${pad2(sunday.getUTCMonth() + 1)}-${pad2(sunday.getUTCDate())}`;

  return {
    dayKey,
    weekKey: weekStart,
    weekLabel: `${weekStart} ~ ${weekEnd}`,
    monthKey,
    yearKey
  };
}

function emptyBucket() {
  return {
    requests: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    costUsd: 0,
    uncachedCostUsd: 0,
    savingsUsd: 0
  };
}

function addToBucket(bucket, req, cost) {
  const total = req.inputTokens + req.cacheReadTokens + req.outputTokens;
  bucket.requests += 1;
  bucket.inputTokens += req.inputTokens;
  bucket.cacheReadTokens += req.cacheReadTokens;
  bucket.outputTokens += req.outputTokens;
  bucket.totalTokens += total;
  bucket.costUsd += cost.costUsd;
  bucket.uncachedCostUsd += cost.uncachedCostUsd;
  bucket.savingsUsd += cost.savingsUsd;
}

function finalizeBucket(bucket) {
  const totalIn = bucket.inputTokens + bucket.cacheReadTokens;
  return {
    ...bucket,
    cacheHitPercent: totalIn > 0 ? Number(((bucket.cacheReadTokens / totalIn) * 100).toFixed(1)) : 0
  };
}

export async function collectDashboard({
  force = false,
  tzOffsetMinutes = -480,
  activeConversationId = '',
  workspaceUris = [],
  scope = 'all'
} = {}) {
  const t0 = Date.now();
  const { appDataDir, geminiConfigDir, pluginDataDir } = getPaths();
  const settings = loadSettings(pluginDataDir);
  const { byId: projectsById, folderMatchers } = readProjectsConfig(geminiConfigDir);

  const convDir = join(appDataDir, 'conversations');
  let dbFiles = [];
  if (existsSync(convDir)) {
    dbFiles = readdirSync(convDir).filter(name => /^[\w-]+\.db$/.test(name)).sort();
  }

  hydrateDbCache(pluginDataDir);
  const activeCutoff = Date.now() - ACTIVE_DB_AGE_MS;
  const parsedDbs = new Map();
  const activeDbIds = new Set();
  const allDbIds = [];
  let cacheDirty = false;
  let parseErrors = 0;

  for (const file of dbFiles) {
    const id = file.slice(0, -3);
    allDbIds.push(id);
    const dbPath = join(convDir, file);
    const stamp = databaseStamp(dbPath);
    const cached = memDbCache.get(id);
    const mainMtime = Number.parseFloat(stamp);
    const hasWal = stamp.split('|')[1] !== '';
    const isActive = hasWal || (Number.isFinite(mainMtime) && mainMtime >= activeCutoff);
    if (isActive) activeDbIds.add(id);

    const shouldReparse = Boolean((force && isActive) || !cached || cached.stamp !== stamp);
    if (!shouldReparse) {
      parsedDbs.set(id, cached.data);
    } else {
      const data = parseConversationDb(appDataDir, id);
      if (data) {
        parsedDbs.set(id, data);
        memDbCache.set(id, { stamp, data });
        cacheDirty = true;
      } else if (cached?.data) {
        parsedDbs.set(id, cached.data);
      } else {
        parseErrors++;
      }
    }
  }

  // Evict removed DBs
  const currentSet = new Set(allDbIds);
  for (const cachedId of [...memDbCache.keys()]) {
    if (!currentSet.has(cachedId)) {
      memDbCache.delete(cachedId);
      cacheDirty = true;
    }
  }
  if (cacheDirty) persistDbCache(pluginDataDir);

  const idsToFetchMeta = activeConversationId && !allDbIds.includes(activeConversationId)
    ? [...allDbIds, activeConversationId]
    : allDbIds;
  const convMetaMap = await fetchConversationMetadata(idsToFetchMeta, activeDbIds, pluginDataDir);

  const importedHistory = loadImportedHistory(pluginDataDir);
  let importedConvCount = 0;
  for (const [pid, proj] of Object.entries(importedHistory.projects)) {
    if (pid && proj && !projectsById.has(pid)) {
      projectsById.set(pid, proj);
      for (const u of proj.uris || []) {
        const norm = normalizeUriPath(u);
        if (norm) folderMatchers.push({ norm, id: pid });
      }
    }
  }
  folderMatchers.sort((a, b) => b.norm.length - a.norm.length);
  for (const [cid, cMeta] of Object.entries(importedHistory.convMeta)) {
    if (cid && cMeta && !convMetaMap.has(cid)) {
      convMetaMap.set(cid, cMeta);
    }
  }
  for (const [cid, cData] of Object.entries(importedHistory.conversations)) {
    if (cid && cData && Array.isArray(cData.requests) && !parsedDbs.has(cid)) {
      parsedDbs.set(cid, cData);
      allDbIds.push(cid);
      importedConvCount += 1;
    }
  }

  // Helper to resolve projectId for any conversation
  const resolveProject = (convId, visited = new Set()) => {
    if (!convId || visited.has(convId)) return { projectId: 'outside-of-project', name: '未分類專案', path: '' };
    visited.add(convId);

    const meta = convMetaMap.get(convId);
    const dbData = parsedDbs.get(convId);

    // 1. Direct projectId from ConversationService
    if (meta?.projectId && projectsById.has(meta.projectId)) {
      const p = projectsById.get(meta.projectId);
      return { projectId: p.id, name: p.id === 'outside-of-project' ? '未分類專案' : p.name, path: p.path };
    }

    // 2. Inherit from parent or root conversation
    const parentId = meta?.parentConversationId || dbData?.parentCidFromDb || '';
    if (parentId && parentId !== convId) {
      const inherited = resolveProject(parentId, visited);
      if (inherited.projectId !== 'outside-of-project') return inherited;
    }
    const rootId = meta?.rootConversationId || '';
    if (rootId && rootId !== convId) {
      const inherited = resolveProject(rootId, visited);
      if (inherited.projectId !== 'outside-of-project') return inherited;
    }

    // 3. Match workspaceUri from DB against known project folders
    if (dbData?.workspaceUri) {
      const normWs = normalizeUriPath(dbData.workspaceUri);
      const matched = folderMatchers.find(m => normWs === m.norm || normWs.startsWith(`${m.norm}/`));
      if (matched && projectsById.has(matched.id)) {
        const p = projectsById.get(matched.id);
        return { projectId: p.id, name: p.name, path: p.path };
      }
      const pPath = prettyPathFromUri(dbData.workspaceUri);
      const label = basename(pPath) || normWs;
      return { projectId: `ws:${normWs}`, name: label, path: pPath };
    }

    if (meta?.projectId) {
      return {
        projectId: meta.projectId,
        name: meta.projectId === 'outside-of-project' ? '未分類專案' : meta.projectId,
        path: ''
      };
    }
    return { projectId: 'outside-of-project', name: '未分類專案', path: '' };
  };

  const resolveProjectFromUris = uris => {
    if (!Array.isArray(uris) || !uris.length) return null;
    for (const rawUri of uris) {
      const normWs = normalizeUriPath(rawUri);
      if (!normWs) continue;
      const matched = folderMatchers.find(m => normWs === m.norm || normWs.startsWith(`${m.norm}/`));
      if (matched && projectsById.has(matched.id)) {
        const p = projectsById.get(matched.id);
        return { projectId: p.id, name: p.name, path: p.path };
      }
      const pPath = prettyPathFromUri(rawUri);
      const label = basename(pPath) || normWs;
      return { projectId: `ws:${normWs}`, name: label, path: pPath };
    }
    return null;
  };

  let scopedProject = null;
  if (scope === 'project') {
    if (activeConversationId) {
      const fromConv = resolveProject(activeConversationId);
      if (fromConv.projectId !== 'outside-of-project' || parsedDbs.has(activeConversationId) || convMetaMap.has(activeConversationId)) {
        scopedProject = fromConv;
      }
    }
    if (!scopedProject || scopedProject.projectId === 'outside-of-project') {
      const fromWs = resolveProjectFromUris(workspaceUris);
      if (fromWs) scopedProject = fromWs;
    }
    if (!scopedProject) {
      scopedProject = { projectId: 'outside-of-project', name: '未分類專案', path: '' };
    }
  }

  // Deduplicate requests globally across all conversations
  const seenReqIds = new Set();
  const dedupedRequests = [];
  const convRequestsMap = new Map();

  for (const id of allDbIds) {
    const dbData = parsedDbs.get(id);
    if (!dbData) continue;
    const list = [];
    for (const r of dbData.requests) {
      if (r.hasExplicitId) {
        if (seenReqIds.has(r.id)) continue;
        seenReqIds.add(r.id);
      }
      dedupedRequests.push(r);
      list.push(r);
    }
    convRequestsMap.set(id, list);
  }

  // Time boundaries in user's local timezone
  const nowParts = localDateParts(Date.now(), tzOffsetMinutes);

  const summaryBuckets = {
    allTime: emptyBucket(),
    today: emptyBucket(),
    thisWeek: emptyBucket(),
    thisMonth: emptyBucket(),
    thisYear: emptyBucket()
  };

  const dailyMap = new Map();
  const weeklyMap = new Map();
  const monthlyMap = new Map();
  const yearlyMap = new Map();
  const projectMap = new Map();
  const globalModelMap = new Map();
  const unpricedSet = new Set();

  const getOrCreateProject = projInfo => {
    let p = projectMap.get(projInfo.projectId);
    if (!p) {
      p = {
        projectId: projInfo.projectId,
        name: projInfo.name,
        path: projInfo.path,
        taskCount: 0,
        subagentCount: 0,
        lastActiveMs: 0,
        ...emptyBucket(),
        modelMap: new Map()
      };
      projectMap.set(projInfo.projectId, p);
    }
    return p;
  };

  const getOrCreateModel = (map, modelKey, modelLabel) => {
    let m = map.get(modelKey);
    if (!m) {
      m = { modelKey, modelLabel, ...emptyBucket() };
      map.set(modelKey, m);
    }
    return m;
  };

  const getOrCreateTime = (map, key, label, subLabel = '') => {
    let item = map.get(key);
    if (!item) {
      item = { key, label, subLabel, ...emptyBucket() };
      map.set(key, item);
    }
    return item;
  };

  if (scopedProject) {
    getOrCreateProject(scopedProject);
  }

  // Pre-build per-conversation stats and process all deduped requests
  const convStatsMap = new Map();
  let scopedConvCount = 0;
  for (const id of allDbIds) {
    const dbData = parsedDbs.get(id);
    if (!dbData) continue;
    const projInfo = resolveProject(id);
    if (scopedProject && projInfo.projectId !== scopedProject.projectId) continue;
    scopedConvCount += 1;
    const meta = convMetaMap.get(id);
    const isSubagent = Boolean(meta?.parentConversationId || dbData.parentCidFromDb);
    const pObj = getOrCreateProject(projInfo);
    if (isSubagent) pObj.subagentCount += 1;
    else pObj.taskCount += 1;
    const convLastMs = Math.max(meta?.updateTimeMs || 0, dbData.dbMtimeMs || 0);
    if (convLastMs > pObj.lastActiveMs) pObj.lastActiveMs = convLastMs;

    const reqs = convRequestsMap.get(id) || [];
    const ownBucket = emptyBucket();
    const convModelMap = new Map();

    for (const r of reqs) {
      const cost = estimateRequestCost(r, settings);
      if (!cost.priced) unpricedSet.add(r.modelKey);

      addToBucket(ownBucket, r, cost);
      addToBucket(getOrCreateModel(convModelMap, r.modelKey, r.modelLabel), r, cost);
      addToBucket(summaryBuckets.allTime, r, cost);

      const pBucket = getOrCreateProject(projInfo);
      addToBucket(pBucket, r, cost);
      addToBucket(getOrCreateModel(pBucket.modelMap, r.modelKey, r.modelLabel), r, cost);

      addToBucket(getOrCreateModel(globalModelMap, r.modelKey, r.modelLabel), r, cost);

      const parts = localDateParts(r.timestampMs, tzOffsetMinutes);
      if (parts.dayKey === nowParts.dayKey) addToBucket(summaryBuckets.today, r, cost);
      if (parts.weekKey === nowParts.weekKey) addToBucket(summaryBuckets.thisWeek, r, cost);
      if (parts.monthKey === nowParts.monthKey) addToBucket(summaryBuckets.thisMonth, r, cost);
      if (parts.yearKey === nowParts.yearKey) addToBucket(summaryBuckets.thisYear, r, cost);

      addToBucket(getOrCreateTime(dailyMap, parts.dayKey, parts.dayKey), r, cost);
      addToBucket(getOrCreateTime(weeklyMap, parts.weekKey, parts.weekLabel, `週一 ${parts.weekKey}`), r, cost);
      addToBucket(getOrCreateTime(monthlyMap, parts.monthKey, parts.monthKey), r, cost);
      addToBucket(getOrCreateTime(yearlyMap, parts.yearKey, `${parts.yearKey} 年`), r, cost);
    }

    const title =
      meta?.title ||
      meta?.summary ||
      dbData.fallbackTitle ||
      `對話 ${id.slice(0, 8)}`;

    convStatsMap.set(id, {
      id,
      title: title.length > 90 ? `${title.slice(0, 90)}...` : title,
      projectId: projInfo.projectId,
      projectName: projInfo.name,
      runState: meta?.runState || 'RUN_STATE_IDLE',
      archived: Boolean(meta?.archived),
      pinned: Boolean(meta?.pinned),
      createTimeMs: meta?.createTimeMs || dbData.dbMtimeMs,
      updateTimeMs: convLastMs,
      isSubagent,
      parentId: meta?.parentConversationId || dbData.parentCidFromDb || '',
      rootId: meta?.rootConversationId || id,
      context: dbData.context,
      usage: finalizeBucket(ownBucket),
      models: [...convModelMap.values()]
        .map(m => finalizeBucket(m))
        .sort((a, b) => b.totalTokens - a.totalTokens)
    });
  }

  // Group subagents under their root/parent top-level tasks
  const topTasks = [];
  const childrenByRoot = new Map();
  for (const task of convStatsMap.values()) {
    if (task.isSubagent) {
      const targetRoot = convStatsMap.has(task.rootId)
        ? task.rootId
        : convStatsMap.has(task.parentId)
          ? task.parentId
          : '';
      if (targetRoot && targetRoot !== task.id) {
        if (!childrenByRoot.has(targetRoot)) childrenByRoot.set(targetRoot, []);
        childrenByRoot.get(targetRoot).push(task);
        continue;
      }
    }
    topTasks.push(task);
  }

  const tasks = topTasks
    .map(task => {
      const children = (childrenByRoot.get(task.id) || []).sort((a, b) => b.updateTimeMs - a.updateTimeMs);
      const rolled = {
        requests: task.usage.requests,
        inputTokens: task.usage.inputTokens,
        cacheReadTokens: task.usage.cacheReadTokens,
        outputTokens: task.usage.outputTokens,
        totalTokens: task.usage.totalTokens,
        costUsd: task.usage.costUsd,
        uncachedCostUsd: task.usage.uncachedCostUsd,
        savingsUsd: task.usage.savingsUsd
      };
      for (const ch of children) {
        rolled.requests += ch.usage.requests;
        rolled.inputTokens += ch.usage.inputTokens;
        rolled.cacheReadTokens += ch.usage.cacheReadTokens;
        rolled.outputTokens += ch.usage.outputTokens;
        rolled.totalTokens += ch.usage.totalTokens;
        rolled.costUsd += ch.usage.costUsd;
        rolled.uncachedCostUsd += ch.usage.uncachedCostUsd;
        rolled.savingsUsd += ch.usage.savingsUsd;
      }
      return {
        ...task,
        subagentCount: children.length,
        totalWithSubagents: finalizeBucket(rolled),
        children: children.map(ch => ({
          id: ch.id,
          title: ch.title,
          updateTimeMs: ch.updateTimeMs,
          context: ch.context,
          usage: ch.usage,
          models: ch.models
        }))
      };
    })
    .sort((a, b) => b.updateTimeMs - a.updateTimeMs);

  // Format projects array
  const projects = [...projectMap.values()]
    .filter(p => p.totalTokens > 0 || !projectsById.get(p.projectId)?.isInternalSidecar)
    .map(p => {
      const fin = finalizeBucket(p);
      const models = [...p.modelMap.values()]
        .map(m => ({
          ...finalizeBucket(m),
          sharePercent: fin.totalTokens > 0 ? Number(((m.totalTokens / fin.totalTokens) * 100).toFixed(1)) : 0
        }))
        .sort((a, b) => b.totalTokens - a.totalTokens);
      return {
        projectId: p.projectId,
        name: p.name,
        path: p.path,
        taskCount: p.taskCount,
        subagentCount: p.subagentCount,
        lastActiveMs: p.lastActiveMs,
        requests: fin.requests,
        inputTokens: fin.inputTokens,
        cacheReadTokens: fin.cacheReadTokens,
        outputTokens: fin.outputTokens,
        totalTokens: fin.totalTokens,
        cacheHitPercent: fin.cacheHitPercent,
        costUsd: fin.costUsd,
        uncachedCostUsd: fin.uncachedCostUsd,
        savingsUsd: fin.savingsUsd,
        models
      };
    })
    .sort((a, b) => b.totalTokens - a.totalTokens);

  // Format global models array (include all used models + defaults for pricing editor)
  const allTimeTokens = summaryBuckets.allTime.totalTokens;
  const allTimeCost = summaryBuckets.allTime.costUsd;
  const models = [...globalModelMap.values()]
    .map(m => {
      const fin = finalizeBucket(m);
      const activeRate = resolveRate(m.modelKey, settings, Date.now());
      const defaultRate = DEFAULT_RATES[m.modelKey] || null;
      return {
        ...fin,
        sharePercent: allTimeTokens > 0 ? Number(((fin.totalTokens / allTimeTokens) * 100).toFixed(1)) : 0,
        costSharePercent: allTimeCost > 0 ? Number(((fin.costUsd / allTimeCost) * 100).toFixed(1)) : 0,
        rate: activeRate,
        defaultNote: defaultRate?.note || ''
      };
    })
    .sort((a, b) => b.totalTokens - a.totalTokens);

  const sortDesc = map => [...map.values()].map(finalizeBucket).sort((a, b) => (a.key < b.key ? 1 : -1));

  // Find active conversation snapshot if provided
  const activeTask = activeConversationId
    ? tasks.find(t => t.id === activeConversationId) || convStatsMap.get(activeConversationId) || null
    : null;

  return {
    scope: scopedProject ? 'project' : 'all',
    scopedProject,
    summary: {
      allTime: finalizeBucket(summaryBuckets.allTime),
      today: finalizeBucket(summaryBuckets.today),
      thisWeek: finalizeBucket(summaryBuckets.thisWeek),
      thisMonth: finalizeBucket(summaryBuckets.thisMonth),
      thisYear: finalizeBucket(summaryBuckets.thisYear)
    },
    activeTask,
    projects,
    tasks,
    timeSeries: {
      daily: sortDesc(dailyMap),
      weekly: sortDesc(weeklyMap),
      monthly: sortDesc(monthlyMap),
      yearly: sortDesc(yearlyMap)
    },
    models,
    defaultRates: DEFAULT_RATES,
    settings,
    meta: {
      dbCount: allDbIds.length,
      convCount: scopedProject ? scopedConvCount : allDbIds.length,
      importedConvCount,
      parseErrors,
      unpricedModels: [...unpricedSet],
      scannedInMs: Date.now() - t0,
      updatedAtMs: Date.now(),
      todayKey: nowParts.dayKey,
      weekLabel: nowParts.weekLabel,
      monthKey: nowParts.monthKey,
      yearKey: nowParts.yearKey
    }
  };
}

function summarizeToolCall(call) {
  const name = String(call?.name || 'tool');
  let args = call?.args || {};
  if (typeof args === 'string') {
    try { args = JSON.parse(args); } catch { args = {}; }
  }
  const rawPath = args.Path || args.AbsolutePath || args.DirectoryPath || args.TargetFile || '';
  const file = rawPath ? basename(String(rawPath).replace(/\\/g, '/')) : '';
  let label = name;
  if (args.toolSummary) label = String(args.toolSummary);
  else if (args.focus) label = String(args.focus);
  else if (args.CommandLine) label = String(args.CommandLine).split(/\r?\n/)[0];
  else if (file) label = `${name} (${file})`;
  else if (args.Description) label = String(args.Description);
  else if (args.Role) label = `${name}: ${args.Role}`;

  let detail = '';
  if (args.CommandLine) detail = String(args.CommandLine);
  else if (rawPath) {
    const range = args.StartLine != null && args.EndLine != null ? ` (L${args.StartLine}-${args.EndLine})` : '';
    detail = `${String(rawPath)}${range}`;
  } else if (args.focus) detail = String(args.focus);
  else if (args.Description) detail = String(args.Description);
  else if (args.Prompt) detail = String(args.Prompt);
  else if (args.query) detail = String(args.query);
  else if (args && typeof args === 'object' && Object.keys(args).length) {
    try { detail = JSON.stringify(args); } catch { detail = ''; }
  }
  if (detail.length > 400) detail = `${detail.slice(0, 400)}...`;

  const startedAtMs = call?.started_at ? Date.parse(call.started_at) : NaN;
  const completedAtMs = call?.completed_at ? Date.parse(call.completed_at) : NaN;
  const durationMs =
    Number.isFinite(startedAtMs) && Number.isFinite(completedAtMs) && completedAtMs >= startedAtMs
      ? completedAtMs - startedAtMs
      : null;
  const isDone = Number.isFinite(completedAtMs) || call?.status === 'DONE' || call?.status === 'COMPLETED';
  return {
    name,
    label: label.length > 56 ? `${label.slice(0, 56)}...` : label,
    detail,
    startedAtMs: Number.isFinite(startedAtMs) ? startedAtMs : null,
    completedAtMs: Number.isFinite(completedAtMs) ? completedAtMs : null,
    durationMs,
    status: isDone ? 'complete' : Number.isFinite(startedAtMs) ? 'running' : 'complete'
  };
}

function parseChecklistMd(markdown) {
  const lines = String(markdown || '').split(/\r?\n/);
  const items = [];
  for (const line of lines) {
    const m = line.match(/^(\s*)[-*+]\s+\[([ xX/\-])\]\s+(.+)/);
    if (!m) continue;
    const mark = m[2];
    const status = /x/i.test(mark) ? 'complete' : /[/\-]/.test(mark) ? 'running' : 'pending';
    items.push({ depth: m[1].length, title: m[3].replace(/\*\*|`/g, '').trim(), status });
  }
  return items
    .filter((item, i) => !items[i + 1] || items[i + 1].depth <= item.depth)
    .map(({ title, status }) => ({ title, status }));
}

export async function readLiveTaskProgress(conversationId = '') {
  if (!conversationId || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(conversationId)) {
    return {
      available: false,
      conversationId: '',
      status: 'idle',
      steps: [],
      recentTools: [],
      allTools: [],
      backgroundTasks: [],
      backgroundCount: 0,
      toolCallCount: 0,
      isEstimated: false,
      activeContext: null
    };
  }

  const { appDataDir } = getPaths();
  const ls = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;

  let convInfo = null;
  if (ls && csrf) {
    try {
      const headers = { 'Content-Type': 'application/json', 'Connect-Protocol-Version': '1', 'x-antigravity-csrf-token': csrf };
      const r = await fetch(`http://${ls}/product.v1.ConversationService/GetConversation`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ conversationId }),
        signal: AbortSignal.timeout(1500)
      });
      if (r.ok) convInfo = await r.json();
    } catch {}
  }

  const dbPath = join(appDataDir, 'conversations', `${conversationId}.db`);
  const stepTimes = new Map();
  let activeContext = null;
  if (existsSync(dbPath)) {
    const dbStamp = databaseStamp(dbPath);
    const cachedCtx = liveDbContextCache.get(conversationId);
    if (cachedCtx && cachedCtx.stamp === dbStamp) {
      activeContext = cachedCtx.context;
    } else {
      const single = parseConversationDb(appDataDir, conversationId);
      if (single?.context) {
        activeContext = single.context;
        liveDbContextCache.set(conversationId, { stamp: dbStamp, context: activeContext });
      } else if (cachedCtx) {
        activeContext = cachedCtx.context;
      }
    }

    if (DatabaseSync) {
      let db;
      try {
        db = openReadOnly(dbPath);
        db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=500;');
        const hasSteps = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='steps'").get();
        if (hasSteps) {
          const stmt = db.prepare('SELECT idx, metadata FROM steps ORDER BY idx');
          for (const row of stmt.iterate()) {
            try {
              const f = fields(row.metadata);
              stepTimes.set(row.idx, {
                createdMs: milliseconds(first(f, 1)),
                finishedMs: milliseconds(first(f, 7)),
                completedMs: milliseconds(first(f, 8)),
                startedMs: milliseconds(first(f, 32))
              });
            } catch {}
          }
        }
      } catch {}
      finally { try { db?.close(); } catch {} }
    }
  }

  const txPath = join(appDataDir, 'brain', conversationId, '.system_generated', 'logs', 'transcript.jsonl');
  let txSteps = [];
  if (existsSync(txPath)) {
    try {
      txSteps = readFileSync(txPath, 'utf8')
        .split('\n')
        .filter(Boolean)
        .flatMap(line => {
          try { return [JSON.parse(line)]; } catch { return []; }
        });
    } catch {}
  }

  let latestUserIdx = -1;
  for (let i = 0; i < txSteps.length; i++) {
    if (txSteps[i]?.type === 'USER_INPUT' && !/^Error: The stream was interrupted/i.test(txSteps[i]?.content || '')) {
      latestUserIdx = i;
    }
  }

  const STEP_MAP = { done: 'complete', in_progress: 'running', pending: 'pending', skipped: 'skipped', failed: 'failed' };
  let prevTurnSteps = [];
  let prevTurnStepsUpdatedAtMs = 0;
  let turnSteps = [];
  let turnStepsUpdatedAtMs = 0;
  let focus = '';
  const turnTools = [];
  const backgroundTasks = [];
  const now = Date.now();

  for (let i = 0; i < txSteps.length; i++) {
    const st = txSteps[i];
    if (st?.type !== 'PLANNER_RESPONSE') continue;
    const timing = stepTimes.get(st.step_index);
    const stepTimeMs = timing?.completedMs ?? timing?.createdMs ?? (st.created_at ? Date.parse(st.created_at) : 0);
    const inCurrentTurn = latestUserIdx >= 0 ? i >= latestUserIdx : true;

    for (const call of st.tool_calls || []) {
      const name = String(call?.name || '');
      if (/(?:^|[:.])update_steps$/.test(name)) {
        let rawList = call?.args?.steps;
        if (typeof rawList === 'string') {
          try { rawList = JSON.parse(rawList); } catch { rawList = null; }
        }
        if (Array.isArray(rawList) && rawList.length) {
          const parsed = rawList
            .map(item => ({
              title: String(item?.title || '').trim(),
              status: STEP_MAP[String(item?.status || '').trim().toLowerCase()] || 'pending'
            }))
            .filter(item => item.title);
          if (inCurrentTurn) {
            turnSteps = parsed;
            turnStepsUpdatedAtMs = stepTimeMs || turnStepsUpdatedAtMs;
          } else {
            prevTurnSteps = parsed;
            prevTurnStepsUpdatedAtMs = stepTimeMs || prevTurnStepsUpdatedAtMs;
          }
        }
      } else if (/(?:^|[:.])update_focus$/.test(name) && inCurrentTurn) {
        const fText = String(call?.args?.focus || '').trim();
        if (fText) focus = fText;
      }

      if (inCurrentTurn) {
        const tc = summarizeToolCall(call);
        if (tc.startedAtMs == null && Number.isFinite(timing?.startedMs || timing?.createdMs)) {
          tc.startedAtMs = timing.startedMs ?? timing.createdMs;
        }
        if (tc.completedAtMs == null && Number.isFinite(timing?.completedMs || timing?.finishedMs)) {
          tc.completedAtMs = timing.completedMs ?? timing.finishedMs;
        }
        if (tc.durationMs == null && tc.startedAtMs != null && tc.completedAtMs != null && tc.completedAtMs >= tc.startedAtMs) {
          tc.durationMs = tc.completedAtMs - tc.startedAtMs;
        }
        turnTools.push(tc);

        const baseName = name.split(/[:.]/).pop() || name;
        const isAsyncKind = /^(invoke_subagent|run_workflow|schedule|swarm)$/.test(baseName) || Boolean(call?.args?.IsDaemon);
        if (tc.status === 'running' || (isAsyncKind && !Number.isFinite(tc.completedAtMs) && call?.status !== 'DONE' && call?.status !== 'COMPLETED')) {
          const kind = /^(invoke_subagent|swarm)$/.test(baseName)
            ? '子代理'
            : baseName === 'run_workflow'
              ? '工作流'
              : baseName === 'schedule'
                ? '排程'
                : call?.args?.IsDaemon
                  ? '背景常駐'
                  : '執行中任務';
          backgroundTasks.push({
            id: call?.id || `${i}-${backgroundTasks.length}`,
            title: tc.label,
            kind,
            status: 'running',
            startedAtMs: tc.startedAtMs,
            durationMs: tc.startedAtMs ? Math.max(0, now - tc.startedAtMs) : tc.durationMs
          });
        }
      }
    }
  }

  const latestUserStep = latestUserIdx >= 0 ? txSteps[latestUserIdx] : null;
  const latestLastStep = txSteps.at(-1);
  const startTiming = latestUserStep ? stepTimes.get(latestUserStep.step_index) : null;
  const endTiming = latestLastStep ? stepTimes.get(latestLastStep.step_index) : null;
  const startedAtMs =
    startTiming?.startedMs ??
    startTiming?.createdMs ??
    (latestUserStep?.created_at ? Date.parse(latestUserStep.created_at) : null);

  const runState = convInfo?.state?.runState || '';
  const isRunning = runState === 'RUN_STATE_RUNNING' || turnTools.some(t => t.status === 'running');
  const isCanceling = runState === 'RUN_STATE_CANCELLING';
  const completedAtMs = isRunning || isCanceling
    ? null
    : (endTiming?.completedMs ?? endTiming?.finishedMs ?? (convInfo?.state?.updateTime ? Date.parse(convInfo.state.updateTime) : null));
  const elapsedMs = Number.isFinite(startedAtMs)
    ? Math.max(0, (completedAtMs ?? now) - startedAtMs)
    : null;

  let steps = isRunning || isCanceling
    ? turnSteps
    : (turnSteps.length ? turnSteps : prevTurnSteps);
  let stepsUpdatedAtMs = isRunning || isCanceling
    ? turnStepsUpdatedAtMs
    : (turnSteps.length ? turnStepsUpdatedAtMs : prevTurnStepsUpdatedAtMs);

  const taskMdPath = join(appDataDir, 'brain', conversationId, 'task.md');
  if (existsSync(taskMdPath)) {
    try {
      const mdMtime = statSync(taskMdPath).mtimeMs;
      const belongsToCurrentTurn = !Number.isFinite(startedAtMs) || mdMtime >= startedAtMs - 2000;
      const canUseMd = isRunning || isCanceling ? belongsToCurrentTurn : true;
      if (canUseMd && (!steps.length || mdMtime > stepsUpdatedAtMs)) {
        const parsedMd = parseChecklistMd(readFileSync(taskMdPath, 'utf8'));
        if (parsedMd.length) steps = parsedMd;
      }
    } catch {}
  }

  const completedSteps = steps.filter(s => s.status === 'complete' || s.status === 'skipped').length;
  const inProgressSteps = steps.filter(s => s.status === 'running').length;
  const totalSteps = steps.length;
  let percent;
  let isEstimated = false;

  if (isRunning || isCanceling) {
    if (totalSteps > 0) {
      percent = Math.min(95, Math.max(5, Math.round(((completedSteps + inProgressSteps * 0.5) / totalSteps) * 100)));
    } else {
      const doneTools = turnTools.filter(t => t.status === 'complete').length;
      percent = turnTools.length === 0 ? 8 : Math.min(92, Math.round(12 + 80 * (1 - Math.exp(-doneTools / 5))));
      isEstimated = true;
    }
  } else {
    percent = totalSteps > 0 ? Math.round((completedSteps / totalSteps) * 100) : 100;
  }

  return {
    available: true,
    conversationId,
    title: convInfo?.annotations?.title || convInfo?.state?.summary || '',
    status: isCanceling ? 'canceling' : isRunning ? 'running' : 'complete',
    focus,
    steps,
    completedSteps,
    totalSteps,
    percent,
    isEstimated,
    recentTools: turnTools.slice(-5),
    allTools: turnTools.slice(-80),
    toolCallCount: turnTools.length,
    backgroundTasks,
    backgroundCount: backgroundTasks.length,
    startedAtMs: Number.isFinite(startedAtMs) ? startedAtMs : null,
    completedAtMs: Number.isFinite(completedAtMs) ? completedAtMs : null,
    elapsedMs,
    activeContext
  };
}

export async function exportMigrationBackup(pluginDataDirOverride = '') {
  const { geminiConfigDir, pluginDataDir: defaultPluginDir } = getPaths();
  const pluginDataDir = pluginDataDirOverride || defaultPluginDir;
  await collectDashboard({ force: false });

  const settings = loadSettings(pluginDataDir);
  const imported = loadImportedHistory(pluginDataDir);
  const localProjects = Object.fromEntries(readProjectsConfig(geminiConfigDir).byId);
  const projects = { ...imported.projects, ...localProjects };
  const convMeta = { ...imported.convMeta, ...loadConvMetaCache(pluginDataDir) };
  const conversations = { ...imported.conversations };
  for (const [id, entry] of memDbCache.entries()) {
    if (entry?.data) conversations[id] = entry.data;
  }

  return {
    schema: 'usage-dashboard-migration-v1',
    exportedAt: new Date().toISOString(),
    sourcePlatform: process.platform,
    settings,
    projects,
    convMeta,
    conversations
  };
}

export function importMigrationBackup(pluginDataDirOverride = '', backup = null, { importSettings = true, importHistory = true } = {}) {
  const { pluginDataDir: defaultPluginDir } = getPaths();
  const pluginDataDir = pluginDataDirOverride || defaultPluginDir;
  if (!backup || typeof backup !== 'object' || backup.schema !== 'usage-dashboard-migration-v1') {
    throw new Error('備份格式不正確 (需為 usage-dashboard-migration-v1 JSON 檔)');
  }

  let settingsApplied = false;
  if (importSettings && backup.settings && typeof backup.settings === 'object') {
    saveSettings(pluginDataDir, backup.settings);
    settingsApplied = true;
  }

  let importedCount = 0;
  const store = loadImportedHistory(pluginDataDir);
  if (importHistory) {
    if (backup.projects && typeof backup.projects === 'object') {
      for (const [pid, proj] of Object.entries(backup.projects)) {
        if (pid && proj && typeof proj === 'object') store.projects[pid] = proj;
      }
    }
    if (backup.convMeta && typeof backup.convMeta === 'object') {
      for (const [cid, cMeta] of Object.entries(backup.convMeta)) {
        if (cid && cMeta && typeof cMeta === 'object') store.convMeta[cid] = cMeta;
      }
    }
    if (backup.conversations && typeof backup.conversations === 'object') {
      for (const [cid, cData] of Object.entries(backup.conversations)) {
        if (cid && cData && Array.isArray(cData.requests)) {
          if (!store.conversations[cid]) importedCount += 1;
          store.conversations[cid] = cData;
        }
      }
    }
    saveImportedHistory(pluginDataDir, store);
  }

  return {
    ok: true,
    importedCount,
    totalImportedStored: Object.keys(store.conversations).length,
    settingsApplied
  };
}

export async function cancelConversation(conversationId = '') {
  if (!conversationId) return { ok: false, error: '找不到目前對話 ID' };
  const ls = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!ls || !csrf) return { ok: false, error: 'Antigravity 語言伺服器未連接' };
  try {
    const res = await fetch(`http://${ls}/exa.language_server_pb.LanguageServerService/CancelCascadeInvocation`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-codeium-csrf-token': csrf },
      body: JSON.stringify({ cascadeId: conversationId }),
      signal: AbortSignal.timeout(3000)
    });
    if (res.ok) return { ok: true };
    const text = await res.text();
    return { ok: false, status: res.status, error: text || `HTTP ${res.status}` };
  } catch (err) {
    return { ok: false, error: err?.message || '暫停請求失敗' };
  }
}
