@echo off
rem Runs this dev copy against the packaged install's real shelf, so both
rem Yugen apps show the same Whael account, history, list and settings.
rem The packaged folder is found by the data file it holds, so its name
rem (which contains a non-ASCII letter) never has to be spelled here.
setlocal
cd /d "%~dp0"

set "ROOT="
for /d %%D in ("%~dp0..\*") do (
  if not defined ROOT if exist "%%~fD\Shared\server\data.json" set "ROOT=%%~fD"
)
if not defined ROOT (
  echo   [Yugen] Could not find the packaged install next to this folder.
  pause
  exit /b 1
)

set "NODE=%ROOT%\Shared\runtime\node\node.exe"
if not exist "%NODE%" set "NODE=node"

set "YUGEN_HOST=127.0.0.1"
set "YUGEN_PORT=8601"
rem No YUGEN_DATA_FILE: the server picks the shelf both apps share, the one
rem at the stick root that also carries My list and history for Akeru.

echo   [Yugen] shared shelf (App Data\shared\data.json)
"%NODE%" serve.js %*
exit /b %errorlevel%
