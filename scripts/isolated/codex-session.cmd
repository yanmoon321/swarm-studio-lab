@echo off
setlocal
if not exist "%~dp0..\..\dist\agent-workflow-swarm.exe" (
  echo Missing local engine. Build the copy with npm run build:swarm. 1>&2
  exit /b 1
)
set "PATH=%~dp0;%PATH%"
codex %*
