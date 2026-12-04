@echo off
setlocal
cd /d "%~dp0" || exit /b 1
title Roxol Deal Watcher
python dashboard.py
if errorlevel 1 pause
