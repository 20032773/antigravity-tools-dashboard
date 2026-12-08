[繁體中文](README.md) | [English](README.en.md)

# Antigravity Tools Dashboard (用量儀表板)

完全遵循 **Google Antigravity 2.0 原生 UI 外掛規範** 打造的本機用量與即時工作監控儀表板（免第三方 npm 套件、無需 CDP 注入、純本機讀取，支援 **Google Material 3 Expressive (M3E)** 與簡約雙主題）。

---

## 為什麼符合 Google Antigravity 規範？

- **標準外掛結構**：採用官方 `plugin.json`、`sidecar.json`、`sidecar_sdk`（`SidecarApp`）與標準入口（`SIDECAR_UI_ENTRYPOINT_AUX_PANE` 與 `SIDECAR_UI_ENTRYPOINT_SIDEBAR`）。
- **零外部相依與零修改宿主**：不更動 Antigravity 本身程式檔或 Electron 環境，安裝檔皆複製至使用者專屬外掛目錄。
- **隱私與安全**：所有 `.db`、對話步驟與設定僅在本機掃描運算，絕不會將任何程式碼、Token 統計或個人對話內容上傳至外部伺服器（僅手動點擊「抓取最新匯率」時才會向公開匯率 API 查詢即時 USD 匯率）。

---

## 主要功能

1. **雙視圖設計**
   - **對話右側輔助面板「儀表板」**：自動鎖定 **目前所在專案** 統計，並提供即時工作監控卡片。
   - **左側邊欄「外掛」下方「用量總覽」**：全螢幕展示 **全部專案** 的跨專案總耗用、每日趨勢長條圖與匯出報表。
2. **即時工作監控與 Google M3E 風格**
   - **背景任務卡片**：收合/展開顯示當前進行中的子代理、工作流、排程或背景指令與耗時。
   - **任務進度卡片**：M3E 8 瓣動態波浪進度圓環、自動修正的即時百分比（不誤沿用上一輪舊進度）、步驟勾選清單、一鍵「暫停」、底部用時計時器與兩層可點擊展開的工具明細。
   - **目前工作與上下文分析（三層展開）**：
     - 第一層：Orchestrator 多模型（規劃 / 執行）進度對比，可點選任一模型或 **`全部 (合計)`**。
     - 第二層：**背景資訊構成**（多色分段進度條 + `MCP 工具`、`系統工具`、`訊息`、`Skills`、`規則`、`系統提示`、`可用空間`）。
     - 第三層：點擊任一分類可直接列出該分類內前 40 筆子項目實際 Token 消耗。
     - 同步整合至「上下文」分頁內每張歷史工作卡片。
3. **版面自訂與控制抽屜**
   - 頂部工具列只保留「重新整理」、「編輯」與「選項 ▾」。
   - **雙層拖曳編輯模式**：大區塊與大區塊互換位置、KPI 小卡與小卡左右互換位置，順序持久化於本機 `settings.json`。
   - **選項抽屜**：切換 M3E 主色系（海藍 / 森綠 / 紫羅蘭）、主題風格、顯示幣別/格式、一鍵「全部卡片展開 / 收合」、匯出報表與換機遷移備份。

---

## 外出 / 新電腦下載與一鍵安裝

### 方式 A：直接從 GitHub 下載 ZIP（免裝 Git）
1. 在本倉庫頁面點擊右上角綠色 **`Code`** -> **`Download ZIP`**。
2. 解壓縮資料夾後：
   - **Windows**：直接雙擊執行 **`一鍵安裝.bat`**（會自動偵測 `node` 或 Antigravity 內建執行環境並寫入正確外掛目錄）。
   - **macOS / Linux**：在該資料夾內執行 `bash install.sh`（或 `node install.mjs`）。
3. 開啟 Antigravity（若已在執行中，按 `Ctrl+R` / `Cmd+R` 重新載入視窗，或重新開啟外掛面板）。

### 方式 B：使用 Git Clone
```bash
git clone https://github.com/20032773/antigravity-tools-dashboard.git
cd antigravity-tools-dashboard
node install.mjs
```

---

## 換新電腦時如何延續歷史資料？

1. **舊電腦**：打開儀表板「選項 ▾」-> 點擊 **「匯出遷移備份」**，會下載 `usage-dashboard-backup-YYYY-MM-DD.json`（含設定、自訂單價、卡片排版與全部對話歷史紀錄）。
2. **新電腦**：完成外掛安裝後，打開「選項 ▾」-> 點擊 **「匯入遷移備份」** 選擇該 `.json` 檔即可。
   - 舊電腦資料會儲存成獨立的 `imported-history-v1.json.gz`，與新電腦未來產生的本機 `.db` **依對話 ID 自動去重並合併統計**，不會覆蓋也不會重複計算。

---

## 備註與注意事項

- **價格僅供估算參考**：各模型 Input / Cache / Output 單價可於「設定」頁籤自行修改；匯率預設值可手動輸入或按「抓取最新匯率」更新。
- **Node.js 與系統相容性**：依賴 Node.js 內建 `node:sqlite`（Antigravity 2.x 內建環境已具備），若在本機單獨執行自測，建議使用 Node.js 22+ / 24+。
- **自行驗證外掛狀態**：可在外掛目錄執行 `node sidecars/dashboard/selftest.mjs` 檢查所有對話資料庫解析、無解析錯誤與功能狀態。
- **Antigravity 主程式更新**：本外掛透過唯讀方式解析對話 `.db` 欄位與 `transcript.jsonl`，若日後官方大幅更改內部 Protobuf 結構，可再依版本微調 `collector.mjs`。
- **檔案與設定存放位置**：
  - 外掛安裝目錄：`~/.gemini/config/plugins/usage-dashboard/`
  - 設定、自訂排版與遷移歷史檔：`~/.gemini/antigravity/plugin_data/usage-dashboard/`
- **解除安裝**：Windows 直接雙擊 **`一鍵解除安裝.bat`**（只會移除外掛目錄，預設保留個人設定與備份檔）；或手動刪除上述外掛安裝目錄。
