@echo off
setlocal
rem agent-bridge Setup. Double-click to open the Setup window.
rem Setup.cmd --console runs the console Setup. Agents call installer\bootstrap.ps1 directly.
if not exist "%~dp0installer\bootstrap.ps1" goto missing
chcp 65001 >nul
set "AB_GUI="
if "%~1"=="" set "AB_GUI=1"
set "AB_ARGS=%*"
if defined AB_ARGS set "AB_ARGS=%AB_ARGS:--console=-Console%"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0installer\bootstrap.ps1" %AB_ARGS%
set "AB_EXIT=%ERRORLEVEL%"
if defined AGENT_BRIDGE_NO_PAUSE goto done
rem The window path closes quietly after a successful setup; errors stay readable.
if defined AB_GUI if "%AB_EXIT%"=="0" goto done
pause
goto done
:missing
echo agent-bridge Setup: the installer folder is missing next to Setup.cmd.
echo Extract the ZIP to a folder first, then run Setup.cmd from that folder.
set "AB_EXIT=1"
if not defined AGENT_BRIDGE_NO_PAUSE pause
:done
endlocal & exit /b %AB_EXIT%
