@echo off
setlocal
cd /d "%~dp0"

set "PY=installer\.cache\runtime\python\python.exe"
if not exist "%PY%" set "PY=C:\Users\Bill\AppData\Local\Python\bin\python.exe"
if not exist "%PY%" set "PY=python"

if exist "helper\.venv\Scripts\python.exe" (
  for /f "tokens=2" %%v in ('"helper\.venv\Scripts\python.exe" --version 2^>^&1') do set "VENV_VER=%%v"
  echo %VENV_VER% | findstr /b "3.13." >nul || (
    echo Recreating helper\.venv with Python 3.13...
    rmdir /s /q "helper\.venv"
  )
)

if not exist "helper\.venv\Scripts\python.exe" (
  echo Creating helper\.venv using %PY%...
  "%PY%" -m venv helper\.venv
  if errorlevel 1 exit /b %errorlevel%
)

echo Running full OpenSing setup ^(helper\firstrun.py^)...
"helper\.venv\Scripts\python.exe" helper\firstrun.py
if errorlevel 1 exit /b %errorlevel%

echo Installing yt-dlp and pedalboard for YouTube and key-shifting...
"helper\.venv\Scripts\python.exe" -m pip install yt-dlp pedalboard
if errorlevel 1 exit /b %errorlevel%

echo.
echo Full setup complete. Run "npm run app" or "npm start" to launch OpenSing.
