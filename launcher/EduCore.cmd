@echo off
rem Opens the centre's app on this computer: double-click this file.
rem It sits at the top of the shared folder, next to the "app" and "launcher" folders
rem (scripts/package.mjs puts it there). The data is kept in this computer's browser profile,
rem never in this folder, so the folder can be copied or sent without carrying any data.
start "" /min "%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "%~dp0launcher\server.ps1"
