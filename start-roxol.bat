@echo off
node "%~dp0tools\mcp\launch-windows-console.mjs"
if errorlevel 1 (
    pause
    exit /b 1
)
