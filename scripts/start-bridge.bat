@echo off
setlocal
cd /d "%~dp0.."
if not exist "bridge\dist\src\index.js" (
  echo Building bridge...
  call npm --prefix bridge run build
  if errorlevel 1 exit /b 1
)
call npm --prefix bridge start
