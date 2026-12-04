@echo off
setlocal
title Roblox Limiteds - Edge Watcher
pushd "%~dp0" || exit /b 1

echo Edge Watcher
echo.
echo   A  Watch and send Discord alerts
echo   P  Preview in this window with Discord off
echo   Q  Quit
echo.
"%SystemRoot%\System32\choice.exe" /C APQ /N /M "Choose A, P, or Q: "
if errorlevel 255 goto menu_error
if errorlevel 3 goto quit
if errorlevel 2 goto preview
if errorlevel 1 goto alerts
goto quit

:alerts
call python -u edge_watcher.py --send-discord
goto finished

:preview
call python -u edge_watcher.py
goto finished

:menu_error
echo Could not open the launcher menu.
pause
popd
exit /b 1

:finished
set "watcher_exit=%errorlevel%"
if not "%watcher_exit%"=="0" pause
popd
exit /b %watcher_exit%

:quit
popd
exit /b 0
