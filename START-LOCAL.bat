@echo off
cd /d "%~dp0"
echo Starting Android Emulator Platform (Local Windows Mode)...
start "" http://localhost:3001
node local-mode\server.js
pause
