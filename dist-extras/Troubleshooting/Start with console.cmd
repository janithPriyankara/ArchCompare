@echo off
title ArchCompare (console)
echo Starting ArchCompare with a visible console. Messages appear below.
echo Close this window to stop the program.
echo.
cd /d "%~dp0..\app"
"..\runtime\node.exe" --max-old-space-size=4096 server.js --dev
echo.
echo ArchCompare stopped.
pause
