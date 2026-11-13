@echo off
cd /d "%~dp0"
rem Start the desktop pet WITH administrator rights.
rem Why: AALC.exe requires admin, and Windows blocks synthetic mouse input
rem from a normal-privilege process into an admin window.
rem First run shows one UAC prompt; after that there is no prompt at all.
powershell -NoProfile -ExecutionPolicy Bypass -File "tools\start-pet.ps1"
