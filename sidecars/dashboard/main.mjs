import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  collectDashboard,
  getPaths,
  readLiveTaskProgress,
  cancelConversation,
  exportMigrationBackup,
  importMigrationBackup
} from './collector.mjs';
import { refreshFxRates, saveSettings } from './pricing.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
let lastSnap = null;

function readAsset(name) {
  return readFileSync(join(__dirname, name), 'utf8');
}

function safeInlineJson(value) {
  return JSON.stringify(value)
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')
    .replaceAll('&', '\\u0026')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029');
}

function safeInlineJs(code) {
  return code.replace(/<\/script/gi, '<\\/script');
}

function renderIndexHtml(surface = 'aux') {
  const title = surface === 'sidebar' ? '用量總覽' : '儀表板';
  const css = readAsset('styles.css');
  const js = safeInlineJs(readAsset('app.js'));
  // Only inject global snapshot into sidebar ("用量總覽"); aux ("儀表板") is scoped to the current project.
  const initialScript =
    surface === 'sidebar' && lastSnap
      ? `<script>window.__INITIAL_DASHBOARD__ = ${safeInlineJson(lastSnap)};</script>`
      : '';
  return `<!doctype html>
<html lang="zh-Hant">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${title}</title>
  <script src="/preload.js"></script>
  <style>${css}</style>
</head>
<body data-surface="${surface}">
  <div id="app" class="app-shell">
    <div class="loading-box">正在掃描本機對話與 Token 統計資料...</div>
  </div>
  ${initialScript}
  <script>${js}</script>
</body>
</html>`;
}

function parseWorkspaceUris(raw) {
  if (Array.isArray(raw)) return raw.filter(u => typeof u === 'string' && u);
  if (typeof raw === 'string' && raw) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed.filter(u => typeof u === 'string' && u);
    } catch {}
    return [raw];
  }
  return [];
}

async function handleDashboard(data = {}) {
  const tzOffsetMinutes = Number.isFinite(Number(data.tzOffsetMinutes))
    ? Number(data.tzOffsetMinutes)
    : -480;
  const scope = data.scope === 'project' ? 'project' : 'all';
  const snap = await collectDashboard({
    force: Boolean(data.force === true || data.force === 'true' || data.force === '1'),
    tzOffsetMinutes,
    activeConversationId: typeof data.activeConversationId === 'string' ? data.activeConversationId : '',
    workspaceUris: parseWorkspaceUris(data.workspaceUris),
    scope
  });
  if (scope === 'all') lastSnap = snap;
  return snap;
}

async function handleSaveSettings(data = {}) {
  const { pluginDataDir } = getPaths();
  saveSettings(pluginDataDir, data);
  return handleDashboard({
    force: false,
    tzOffsetMinutes: data.tzOffsetMinutes,
    activeConversationId: data.activeConversationId,
    workspaceUris: data.workspaceUris,
    scope: data.scope
  });
}

async function handleRefreshFx(data = {}) {
  const { pluginDataDir } = getPaths();
  await refreshFxRates(pluginDataDir);
  return handleDashboard({
    force: false,
    tzOffsetMinutes: data.tzOffsetMinutes,
    activeConversationId: data.activeConversationId,
    workspaceUris: data.workspaceUris,
    scope: data.scope
  });
}

async function handleExportBackup() {
  const { pluginDataDir } = getPaths();
  return exportMigrationBackup(pluginDataDir);
}

async function handleImportBackup(data = {}) {
  const { pluginDataDir } = getPaths();
  const payload = data.backup || data;
  const summary = importMigrationBackup(pluginDataDir, payload, {
    importSettings: data.importSettings !== false,
    importHistory: data.importHistory !== false
  });
  const dashboard = await handleDashboard({
    force: false,
    tzOffsetMinutes: data.tzOffsetMinutes,
    activeConversationId: data.activeConversationId,
    workspaceUris: data.workspaceUris,
    scope: data.scope
  });
  return { ...summary, dashboard };
}

async function startSidecar() {
  const { SidecarApp, Response } = await import('sidecar_sdk');
  const app = new SidecarApp();

  app.page('/', () => new Response(renderIndexHtml('aux'), { contentType: 'text/html; charset=utf-8' }));
  app.page('/overview', () => new Response(renderIndexHtml('sidebar'), { contentType: 'text/html; charset=utf-8' }));
  app.page('/styles.css', () => new Response(readAsset('styles.css'), { contentType: 'text/css; charset=utf-8' }));
  app.page('/app.js', () => new Response(readAsset('app.js'), { contentType: 'application/javascript; charset=utf-8' }));

  app.api('/api/dashboard', handleDashboard, 'POST');
  app.api('/api/dashboard', handleDashboard, 'GET');
  app.api('/api/task-progress', data => readLiveTaskProgress(data?.activeConversationId || data?.conversationId || ''), 'POST');
  app.api('/api/task-progress', data => readLiveTaskProgress(data?.activeConversationId || data?.conversationId || ''), 'GET');
  app.api('/api/cancel-task', data => cancelConversation(data?.conversationId || data?.activeConversationId || ''), 'POST');
  app.api('/api/settings', handleSaveSettings, 'POST');
  app.api('/api/refresh-fx', handleRefreshFx, 'POST');
  app.api('/api/backup/export', handleExportBackup, 'POST');
  app.api('/api/backup/export', handleExportBackup, 'GET');
  app.api('/api/backup/import', handleImportBackup, 'POST');

  // Pre-warm dashboard snapshot so the first page open renders immediately.
  void handleDashboard({ force: false }).catch(() => {});

  await app.run();
}

function startStandalone(port = 47890) {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${port}`);
    try {
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/overview')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(renderIndexHtml(url.pathname === '/overview' ? 'sidebar' : 'aux'));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/preload.js') {
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
        res.end('window.sidecar = { conversationId: "", fetch: (u, o) => fetch(u, o), ui: { toggleConversation(){} } };');
        return;
      }
      if (req.method === 'GET' && url.pathname === '/styles.css') {
        res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' });
        res.end(readAsset('styles.css'));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/app.js') {
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
        res.end(readAsset('app.js'));
        return;
      }
      if (req.method === 'POST' && ['/api/dashboard', '/api/task-progress', '/api/cancel-task', '/api/settings', '/api/refresh-fx', '/api/backup/export', '/api/backup/import'].includes(url.pathname)) {
        let raw = '';
        for await (const chunk of req) raw += chunk;
        const body = raw.trim() ? JSON.parse(raw) : {};
        const out =
          url.pathname === '/api/dashboard'
            ? await handleDashboard(body)
            : url.pathname === '/api/task-progress'
              ? await readLiveTaskProgress(body.activeConversationId || body.conversationId || '')
              : url.pathname === '/api/cancel-task'
                ? await cancelConversation(body.conversationId || body.activeConversationId || '')
                : url.pathname === '/api/settings'
                  ? await handleSaveSettings(body)
                  : url.pathname === '/api/refresh-fx'
                    ? await handleRefreshFx(body)
                    : url.pathname === '/api/backup/export'
                      ? await handleExportBackup()
                      : await handleImportBackup(body);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(out));
        return;
      }
      res.writeHead(404);
      res.end('Not found');
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: err.message }));
    }
  });
  server.listen(port, '127.0.0.1', () => {
    console.log(`[usage-dashboard] standalone preview on http://127.0.0.1:${port}`);
  });
}

if (process.argv.includes('--standalone')) {
  const portArg = process.argv.find(a => a.startsWith('--port='));
  startStandalone(portArg ? Number(portArg.slice(7)) : 47890);
} else {
  startSidecar().catch(err => {
    console.error('[usage-dashboard] sidecar failed:', err);
    process.exit(1);
  });
}
