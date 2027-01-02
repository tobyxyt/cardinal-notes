@echo off
cd /d "%~dp0"
call npm run lan
if errorlevel 1 pause
