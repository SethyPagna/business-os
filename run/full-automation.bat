@echo off
chcp 65001 >nul 2>&1
setlocal

REM ==========================================================================
REM  FIRST SET-UP OF A NEW SHOP ONLY. It stops at once unless
REM  BUSINESS_OS_FIRST_SETUP=1; a running shop is released on GitHub.
REM  In one step: install -> local typechecks + regression tests -> build
REM  frontend -> migrate BOTH production D1 databases -> sync integration
REM  secrets -> wrangler deploy -> live health check. See
REM  ops\scripts\powershell\full-automation.ps1 for the implementation.
REM
REM  Arguments are forwarded verbatim (%* on the powershell line below), so
REM  the .ps1 parameters work from here unchanged:
REM    run\full-automation.bat              deploys wrangler.toml      (paid)
REM    run\full-automation.bat -Plan free   deploys wrangler.free.toml (free)
REM  Only the deploy step differs; see DEPLOY.md "Free vs paid deploy".
REM ==========================================================================

if defined BUSINESS_OS_REPO_ROOT (
  set "ROOT=%BUSINESS_OS_REPO_ROOT%"
) else (
  for %%I in ("%~dp0..") do set "ROOT=%%~fI"
)
if "%ROOT:~-1%"=="\" set "ROOT=%ROOT:~0,-1%"

powershell -NoProfile -ExecutionPolicy Bypass -File "%ROOT%\ops\scripts\powershell\full-automation.ps1" %*
set "EXIT_CODE=%ERRORLEVEL%"
echo.
if "%EXIT_CODE%"=="0" (
  echo [DONE] Full Business OS automation finished.
) else (
  echo [ERROR] Full Business OS automation failed. Review the step above.
)
if not "%BUSINESS_OS_NO_PAUSE%"=="1" pause
exit /b %EXIT_CODE%
