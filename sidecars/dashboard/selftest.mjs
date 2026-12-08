import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectDashboard, exportMigrationBackup, readLiveTaskProgress } from './collector.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const pluginRoot = resolve(__dirname, '..', '..');

function findMiddleDots(dir, found = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      findMiddleDots(full, found);
    } else if (/\.(mjs|js|css|html|json|md|svg)$/i.test(name)) {
      const text = readFileSync(full, 'utf8');
      if (text.includes('\u00b7')) found.push(full);
    }
  }
  return found;
}

async function run() {
  const data = await collectDashboard({ force: true, tzOffsetMinutes: -480 });
  const failures = [];

  if (data.meta.parseErrors > 0) {
    failures.push(`parseErrors=${data.meta.parseErrors} (expected 0)`);
  }
  if (data.meta.unpricedModels.length > 0) {
    failures.push(`unpricedModels=${JSON.stringify(data.meta.unpricedModels)} (expected [])`);
  }

  const allTokens = data.summary.allTime.totalTokens;
  const projectSum = data.projects.reduce((s, p) => s + p.totalTokens, 0);
  if (projectSum !== allTokens) {
    failures.push(`projectSum (${projectSum}) !== allTime (${allTokens})`);
  }

  for (const p of data.projects) {
    const mSum = p.models.reduce((s, m) => s + m.totalTokens, 0);
    if (mSum !== p.totalTokens) {
      failures.push(`project ${p.name} model sum (${mSum}) !== project total (${p.totalTokens})`);
    }
  }

  for (const gran of ['daily', 'weekly', 'monthly', 'yearly']) {
    const tSum = (data.timeSeries[gran] || []).reduce((s, r) => s + r.totalTokens, 0);
    if (tSum !== allTokens) {
      failures.push(`timeSeries.${gran} sum (${tSum}) !== allTime (${allTokens})`);
    }
  }

  const tasksWithCtx = data.tasks.filter(t => t.context && t.context.usedTokens > 0);
  if (data.tasks.length === 0 || tasksWithCtx.length === 0) {
    failures.push(`tasks=${data.tasks.length}, tasksWithCtx=${tasksWithCtx.length}`);
  }

  const dotFiles = findMiddleDots(pluginRoot);
  if (dotFiles.length > 0) {
    failures.push(`middle-dot found in: ${dotFiles.join(', ')}`);
  }

  // Test single-project scope (aux pane) using an existing local task dynamically
  const sampleTask = data.tasks.find(t => t.projectId !== 'outside-of-project') || data.tasks[0] || null;
  const sampleProj = sampleTask ? data.projects.find(p => p.projectId === sampleTask.projectId) : null;
  let scoped = null;
  if (sampleTask) {
    scoped = await collectDashboard({
      force: false,
      tzOffsetMinutes: -480,
      scope: 'project',
      activeConversationId: sampleTask.id
    });
    if (sampleProj && scoped.scopedProject?.name !== sampleProj.name) {
      failures.push(`scoped.scopedProject.name=${scoped.scopedProject?.name} (expected ${sampleProj.name})`);
    }
    if (scoped.projects.length !== 1) {
      failures.push(`scoped.projects length=${scoped.projects.length}`);
    }
    if (sampleProj && scoped.summary.allTime.totalTokens !== sampleProj.totalTokens) {
      failures.push(`scoped totalTokens (${scoped.summary.allTime.totalTokens}) !== global (${sampleProj.totalTokens})`);
    }
    if (sampleProj && scoped.tasks.some(t => t.projectId !== sampleProj.projectId)) {
      failures.push('scoped.tasks contains another project task');
    }
    if (scoped.activeTask && !Array.isArray(scoped.activeTask.context?.modelContexts)) {
      failures.push('scoped.activeTask.context.modelContexts missing');
    }
    if (scoped.activeTask && !Array.isArray(scoped.activeTask.context?.categories)) {
      failures.push('scoped.activeTask.context.categories missing');
    }
    if (scoped.activeTask && !scoped.activeTask.context?.modelContexts?.every(mc => Array.isArray(mc.categories) && mc.categories.length > 0)) {
      failures.push('scoped.activeTask.context.modelContexts missing per-model categories');
    }
  }

  let liveTask = null;
  if (sampleTask) {
    liveTask = await readLiveTaskProgress(sampleTask.id);
    if (!liveTask.available) {
      failures.push(`liveTask invalid: available=${liveTask.available}`);
    }
    if (liveTask.status === 'running' && liveTask.percent >= 100) {
      failures.push(`liveTask percent invalid while running: ${liveTask.percent}%`);
    }
    if (!liveTask.activeContext || !(liveTask.activeContext.usedTokens >= 0)) {
      failures.push('liveTask.activeContext missing');
    }
    if (!Array.isArray(liveTask.backgroundTasks)) {
      failures.push('liveTask.backgroundTasks missing');
    }
  }

  const backup = await exportMigrationBackup();
  const backupConvCount = Object.keys(backup?.conversations || {}).length;
  if (backup?.schema !== 'usage-dashboard-migration-v1' || !backup.settings || (data.meta.dbCount > 0 && backupConvCount === 0)) {
    failures.push(`backup invalid: schema=${backup?.schema}, convs=${backupConvCount}`);
  }

  console.log(JSON.stringify({
    ok: failures.length === 0,
    failures,
    liveTaskCheck: liveTask ? {
      status: liveTask.status,
      percent: liveTask.percent,
      isEstimated: liveTask.isEstimated,
      completedSteps: liveTask.completedSteps,
      totalSteps: liveTask.totalSteps,
      toolCallCount: liveTask.toolCallCount,
      recentToolsCount: liveTask.recentTools.length,
      allToolsCount: liveTask.allTools?.length || 0,
      backgroundCount: liveTask.backgroundCount,
      hasActiveContext: Boolean(liveTask.activeContext),
      activeModelLabel: liveTask.activeContext?.currentModelLabel || '',
      elapsedMs: liveTask.elapsedMs
    } : null,
    backupCheck: {
      schema: backup.schema,
      backupConvCount
    },
    scopedCheck: scoped ? {
      scopedProject: scoped.scopedProject?.name,
      scopedTokens: scoped.summary.allTime.totalTokens,
      scopedTasks: scoped.tasks.length,
      scopedModels: scoped.models.length,
      activeTaskModelContexts: scoped.activeTask?.context?.modelContexts || []
    } : null,
    stats: {
      dbCount: data.meta.dbCount,
      parseErrors: data.meta.parseErrors,
      scannedInMs: data.meta.scannedInMs,
      unpricedModels: data.meta.unpricedModels,
      allTimeTokens: allTokens,
      allTimeCostUsd: Number(data.summary.allTime.costUsd.toFixed(2)),
      allTimeCostTwd: Math.round(data.summary.allTime.costUsd * (data.settings.fxRates.TWD || 32.5)),
      todayTokens: data.summary.today.totalTokens,
      thisWeekTokens: data.summary.thisWeek.totalTokens,
      thisMonthTokens: data.summary.thisMonth.totalTokens,
      thisYearTokens: data.summary.thisYear.totalTokens,
      projectCount: data.projects.length,
      projects: data.projects.map(p => ({
        name: p.name,
        totalTokens: p.totalTokens,
        costUsd: Number(p.costUsd.toFixed(2)),
        models: p.models.map(m => `${m.modelLabel}:${m.totalTokens}`)
      })),
      taskCount: data.tasks.length,
      tasksWithContext: tasksWithCtx.length,
      modelCount: data.models.length
    }
  }, null, 2));

  if (failures.length > 0) process.exit(1);
}

run().catch(err => {
  console.error(err);
  process.exit(1);
});
