@echo off
setlocal
cd /d "%~dp0"
if exist "%~dp0luban-creator.cmd" (
  call "%~dp0luban-creator.cmd" --soul
  exit /b
)
if not exist "dist\web-ui\creator.html" (
  call npm run build
  if errorlevel 1 exit /b 1
)
start "" "%~dp0node_modules\electron\dist\electron.exe" "%~dp0apps\creator" --soul
