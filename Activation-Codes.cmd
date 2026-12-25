@echo off
rem Opens the activation codes window, for the seller only. It signs codes with the private
rem key in %USERPROFILE%\.educore-license and logs them next to it. This file never goes
rem into the customer ZIP.
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed. Install it from https://nodejs.org and try again.
  pause
  exit /b 1
)
start "EduCore codes" /min cmd /c "node scripts\license-gui.mjs || pause"
