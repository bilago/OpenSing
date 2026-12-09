@echo off
setlocal
cd /d "%~dp0"

set "PY=installer\.cache\runtime\python\python.exe"
if not exist "%PY%" set "PY=C:\Users\Bill\AppData\Local\Python\bin\python.exe"
if not exist "%PY%" set "PY=python"

if not exist "helper\.venv\Scripts\python.exe" (
  echo Creating helper\.venv using %PY%...
  "%PY%" -m venv helper\.venv
  if errorlevel 1 exit /b %errorlevel%
)

echo Installing quick-start Python packages ^(requests, websockets, keyring, yt-dlp^)...
"helper\.venv\Scripts\python.exe" -m pip install requests websockets keyring yt-dlp pedalboard soundfile
if errorlevel 1 exit /b %errorlevel%

echo.
echo Quick setup complete. Run "npm run app" or "npm start" to launch OpenSing.
