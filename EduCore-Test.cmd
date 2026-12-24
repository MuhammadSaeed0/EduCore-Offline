@echo off
rem The seller's own copy of the app, for trying it out with test data: double-click this file.
rem Its data stays in its own browser profile (%LOCALAPPDATA%\EduCore Offline\Test) at its own
rem address (http://localhost:41730/), apart from the customers' copy, and never goes into the
rem files that are shared with customers ("npm run package" builds those).
rem It opens the last build (dist); "npm run build" refreshes it after the code changes.
setlocal
cd /d "%~dp0"
if not exist "dist\EduCore-Offline\browser\index.html" (
  echo Building the app for the first time. This takes a minute...
  call npm run build
  if errorlevel 1 (
    echo The build failed. See the messages above.
    pause
    exit /b 1
  )
)
start "" /min "%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "%~dp0launcher\server.ps1" -Root "%~dp0dist\EduCore-Offline\browser" -Port 41730 -BrowserProfile "%LOCALAPPDATA%\EduCore Offline\Test"
