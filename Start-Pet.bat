@echo off
cd /d "%~dp0"
rem First run: bootstrap.ps1 checks for Node.js and electron, and installs them
rem automatically if missing (nothing is written to the system - it uses a portable
rem Node under .runtime\ and a local node_modules\).
rem Once ready it hands over to start-pet.ps1, which does the single-instance check,
rem the elevation prompt and the detached launch.
powershell -NoProfile -ExecutionPolicy Bypass -File "tools\bootstrap.ps1"
if errorlevel 1 pause
