@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

echo ==================================================
echo   Antigravity 用量儀表板 (Google M3E 版) 一鍵安裝
echo ==================================================
echo.

set "NODE_BIN="
where node >nul 2>nul
if %errorlevel% equ 0 (
  set "NODE_BIN=node"
)

if not defined NODE_BIN (
  if exist "%APPDATA%\Antigravity\bin\agy-node.cmd" (
    set "NODE_BIN=%APPDATA%\Antigravity\bin\agy-node.cmd"
  )
)

if not defined NODE_BIN (
  echo [錯誤] 找不到 Node.js 或 Antigravity 內建執行環境。
  echo 請先安裝 Node.js 22.13 以上版本，或先啟動一次 Antigravity 後再重試。
  echo.
  pause
  exit /b 1
)

call "%NODE_BIN%" "%~dp0install.mjs"
if %errorlevel% neq 0 (
  echo.
  echo [錯誤] 安裝失敗，請確認 Antigravity 外掛目錄是否有寫入權限。
  pause
  exit /b 1
)

echo.
echo [完成] 已成功安裝到：
echo   %USERPROFILE%\.gemini\config\plugins\usage-dashboard
echo.
echo 使用方式：
echo   1. 若 Antigravity 目前正在執行，請在視窗內按 Ctrl+R 重新載入。
echo   2. 左側邊欄「外掛」正下方 -> 「用量總覽」可查看全部專案統計。
echo   3. 對話右上角「⋮」->「外掛」->「用量儀表板」可查看目前專案統計。
echo.
pause
