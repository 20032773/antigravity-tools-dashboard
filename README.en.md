[繁體中文](README.md) | [English](README.en.md)

# Antigravity Tools Dashboard

A native local UI plugin built strictly following the **Google Antigravity 2.0 plugin specification** to track token consumption, estimated cost, context window breakdown, and live task execution progress. Zero third-party npm dependencies, zero CDP injection, and full **Google Material 3 Expressive (M3E)** + Minimal Default theme support (auto Dark/Light sync).

---

## Google Antigravity Compliance & Privacy

- **Standard Plugin Manifest & SDK**: Uses official `plugin.json`, `sidecar.json`, `sidecar_sdk` (`SidecarApp`), and native UI entrypoints (`SIDECAR_UI_ENTRYPOINT_AUX_PANE` and `SIDECAR_UI_ENTRYPOINT_SIDEBAR`).
- **Zero Host Modification**: Never modifies Antigravity binaries or Electron files; installs cleanly into your user plugins folder.
- **Local-First & Private**: All `.db` databases, step timelines, and settings stay 100% local. No conversation data, code, or usage logs are ever uploaded externally (only a manual click on "Fetch Latest FX Rate" queries a public USD FX endpoint).

---

## Key Features

1. **Dual Entrypoints**
   - **Aux Pane (`儀表板`)**: Automatically scoped to the **current workspace/project**, plus real-time live task and context monitoring.
   - **Left Sidebar (`用量總覽`)**: Full-screen **all-projects** overview with daily trends, per-project & per-model breakdown, and CSV/JSON exports.
2. **Real-Time Task Monitor & Google M3E Visuals**
   - **Background Tasks Card**: Collapsible list of active subagents, workflows, schedules, or background daemon commands with live elapsed timers.
   - **Task Progress Card**: Google M3E 8-lobe circular wavy progress indicator, accurate live turn percentage (without leaking stale percentages from previous turns), step checklist, one-click Pause/Stop button, live timer, and 2-level expandable tool-call trace.
   - **3-Level Expandable Context Breakdown (`目前工作` & `上下文` tab)**:
     - Level 1: Orchestrator multi-model context bars (Planner vs Execution), clickable to inspect any single model or **All Models Combined**.
     - Level 2: Multi-color segmented Context Breakdown (`MCP 工具`, `系統工具`, `訊息`, `Skills`, `規則`, `系統提示`, `可用空間`).
     - Level 3: Click any category to inspect its top 40 child items sorted by token usage.
3. **Customizable Layout & Control Drawer**
   - Minimal single-row topbar (`Refresh`, `Edit`, `Options`) with a single-row navigation tab bar (`Flexbox` responsive).
   - **Two-Tier Drag-to-Reorder Edit Mode**: Swap top-level blocks with blocks and KPI summary cards with KPI cards; layout order persists locally in `settings.json`.
   - **Options Drawer**: Switch M3E palette (Ocean Blue / Forest Green / Violet), toggle themes & currency display, one-click Expand/Collapse All cards, export CSV/JSON, and export/import migration backups.

---

## Download & One-Click Installation on a New Machine

### Option A: Download ZIP Directly (No Git Required)
1. Click **`Releases`** (or green **`Code`** -> **`Download ZIP`**) on GitHub to download `usage-dashboard-installer.zip`.
2. Extract the archive:
   - **Windows**: Double-click **`一鍵安裝.bat`** (auto-detects Node.js or Antigravity's bundled runtime).
   - **macOS / Linux**: Run `bash install.sh` (or `node install.mjs`) in Terminal.
3. Open Antigravity (or press `Ctrl+R` / `Cmd+R` if already open).

### Option B: Git Clone
```bash
git clone https://github.com/20032773/antigravity-tools-dashboard.git
cd antigravity-tools-dashboard
node install.mjs
```

---

## Migrating Data to Another Computer

1. **Old PC**: Open **Options** -> click **匯出遷移備份** (Export Migration Backup) to download `usage-dashboard-backup-YYYY-MM-DD.json` containing all settings, custom pricing rates, card layout order, and conversation history.
2. **New PC**: Install the plugin, open **Options** -> click **匯入遷移備份** (Import Migration Backup), and select that `.json` file.
   - Imported history is saved in `imported-history-v1.json.gz` and automatically deduplicated & merged by conversation ID alongside future `.db` sessions on the new machine.

---

## Notes & Precautions

- **Cost Estimates**: Built-in USD rates and FX defaults are reference estimates; actual billing depends on your account provider. Rates can be edited anytime under the Settings tab.
- **Runtime Requirement**: Uses Node.js built-in `node:sqlite` (included in Antigravity 2.x; for standalone CLI self-test runs, Node.js 22+ / 24+ is recommended).
- **Self-Test Verification**: Run `node sidecars/dashboard/selftest.mjs` inside the repository to verify DB parsing, context snapshots, live progress tracking, migration export, and zero lint errors.
- **File Locations**:
  - Installed plugin: `~/.gemini/config/plugins/usage-dashboard/`
  - Settings, layout & imported history: `~/.gemini/antigravity/plugin_data/usage-dashboard/`
- **Uninstall**: On Windows, double-click **`一鍵解除安裝.bat`** (removes plugin files while preserving personal settings/backups), or remove `~/.gemini/config/plugins/usage-dashboard/`.
