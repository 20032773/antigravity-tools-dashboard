@echo off
chcp 65001 >nul
setlocal

echo ==================================================
echo   Antigravity 用量儀表板 - 一鍵解除安裝
echo ==================================================
echo.

set "TARGET=%USERPROFILE%\.gemini\config\plugins\usage-dashboard"
if exist "%TARGET%" (
  rmdir /s /q "%TARGET%"
  if exist "%TARGET%" (
    echo [錯誤] 部分檔案正在被 Antigravity 佔用。請先完全關閉 Antigravity 後再執行一次。
    echo.
    pause
    exit /b 1
  )
  echo [完成] 已移除外掛：%TARGET%
) else (
  echo [提示] 尚未安裝用量儀表板外掛（找不到 %TARGET%）。
)

echo.
echo 註：你的單價與匯率設定檔仍保留於 %USERPROFILE%\.gemini\antigravity\plugin_data\usage-dashboard。
echo.
pause
