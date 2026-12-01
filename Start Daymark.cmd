@echo off
setlocal
cd /d "%~dp0"
set "DAYMARK_URL=http://127.0.0.1:4173"

powershell -NoProfile -ExecutionPolicy Bypass -Command "try { Invoke-WebRequest -UseBasicParsing -Uri '%DAYMARK_URL%/api/status' -TimeoutSec 2 | Out-Null; exit 0 } catch { exit 1 }"
if not errorlevel 1 (
  echo Daymark is already running. Opening it now...
  start "" "%DAYMARK_URL%"
  exit /b 0
)

echo Starting Daymark...
start "" /b powershell -NoProfile -WindowStyle Hidden -Command "Start-Sleep -Seconds 2; Start-Process '%DAYMARK_URL%'"

set "BUNDLED_NODE=%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"
if exist "%BUNDLED_NODE%" (
  "%BUNDLED_NODE%" server.js
) else (
  where node >nul 2>nul
  if errorlevel 1 (
    echo.
    echo Daymark needs Node.js 24 or newer. Install it from https://nodejs.org and try again.
    echo.
    pause
    exit /b 1
  )
  node server.js
)

echo.
echo Daymark has stopped. This window can be closed.
pause
