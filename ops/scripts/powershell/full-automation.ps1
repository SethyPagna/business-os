# =============================================================================
#  full-automation.ps1
#
#  Cloudflare-only replacement for the old Docker "verify -> build image ->
#  start container" pipeline. Business OS has no self-hosted backend anymore
#  (see PORTING_STATUS.md) - the only thing to "release" is the Cloudflare
#  Worker + its static frontend assets, and the only thing to "start" is
#  confirming the already-always-on Workers URL is actually serving the new
#  code. This script therefore does, in order:
#
#    1. Remove known stray/archived files that can linger when an update is
#       copied over an existing folder without deleting removed files first
#    2. Install dependencies for the frontend and Cloudflare Worker
#       (`npm ci` when a lockfile exists, so a declared-but-not-installed
#       dependency fails loudly here instead of two steps later at typecheck)
#    3. Run the full local release gate: frontend + Worker typechecks and
#       both regression suites. Any failure stops the release before remote work.
#    4. Build the frontend (output consumed by wrangler as [assets])
#    5. Apply pending migrations to BOTH remote D1 databases: the primary
#       business-os database and the business-os-import staging database
#    6. Push the integration secrets from cloudflare/.dev.vars to Cloudflare
#       (the list in scripts/sync-secrets.cjs; never the keys data is locked with)
#    7. `wrangler deploy`
#    8. Poll the real public Workers URL's /health endpoint until it
#       reports status=ok (or timeout). NOTE: /health's version string is a
#       static constant in src/index.ts, so this confirms the Worker is
#       serving and healthy -- it cannot by itself prove WHICH version is
#       live. wrangler deploy's own success is the versioning signal.
#
#  Steps 5-7 authenticate automatically via cloudflare/.wrangler-auth.local
#  (CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID) if that file exists --
#  no `wrangler login` needed. See cloudflare/README.md.
#
#  Any failed step stops the script with a non-zero exit code and a clear
#  [ERROR] line naming the step, matching run\full-automation.bat's
#  pass/fail messaging.
#
#  Usage:
#    powershell -NoProfile -ExecutionPolicy Bypass -File full-automation.ps1
#    powershell -NoProfile -ExecutionPolicy Bypass -File full-automation.ps1 -Plan free
#    (normally invoked via run\full-automation.bat, not directly -- that
#     wrapper forwards %* verbatim, so `run\full-automation.bat -Plan free`
#     reaches this parameter unchanged)
#
#  -Plan free|paid  (default: paid) selects WHICH wrangler config the deploy
#    step uses, and nothing else:
#      paid -> cloudflare/wrangler.toml       (npm run deploy)
#      free -> cloudflare/wrangler.free.toml  (npm run deploy:free)
#    Every step before it -- stray cleanup, install, gate, frontend build,
#    both remote D1 migrations, secret push -- is identical on either plan,
#    because the two configs deploy the SAME Worker name against the SAME
#    database ids, bucket, KV namespace, queues, crons and routes. The
#    default is deliberately paid: an operator who forgets the flag must not
#    silently deploy a config that halves every in-app ceiling. See
#    DEPLOY.md "Free vs paid deploy" and cloudflare/src/lib/planTier.ts.
#
#  Env overrides:
#    BUSINESS_OS_FIRST_SETUP - must be 1: this script is only for the first
#                              set-up of a new shop, see DEPLOY.md
#    BUSINESS_OS_REPO_ROOT   - repo root (default: two levels up from this file)
#    BUSINESS_OS_HEALTH_URL  - full health-check URL
#                              (default: https://admin.leangbeauty.com/health,
#                              taken from cloudflare/wrangler.toml's admin route)
#    BUSINESS_OS_HEALTH_TIMEOUT_SEC - seconds to poll before giving up (default: 60)
#    BUSINESS_OS_SKIP_INSTALL - set to 1 to skip the dependency-install step
#                                (e.g. a repeat run right after one that just installed)
# =============================================================================

param(
  # PowerShell validates this before the first step runs, which is the point:
  # a typo like -Plan fre fails immediately instead of falling through to the
  # paid default after the gate, the build and two remote D1 migrations.
  [ValidateSet('free', 'paid')]
  [string]$Plan = 'paid'
)

$ErrorActionPreference = 'Stop'

# This publishes whatever is in the folder. A running shop is released on
# GitHub, which tests first and takes a restore point.
if ($env:BUSINESS_OS_FIRST_SETUP -ne '1') {
  Write-Host "To release an update, use the release on GitHub (Actions, then Deploy); this old script is only for the first set-up of a new shop, with BUSINESS_OS_FIRST_SETUP=1." -ForegroundColor Red
  exit 1
}

# See verify-local.ps1's matching comment for the full writeup: on
# PowerShell 7.3+ this defaults to $true, which promotes a native
# command's non-zero exit code straight to a terminating exception under
# $ErrorActionPreference = 'Stop' -- before Invoke-Step's own
# `if ($LASTEXITCODE -ne 0)` check below ever runs. Off restores
# PS 5.1/6-style behavior (exit code only); harmless no-op on versions
# that don't recognize the variable.
$PSNativeCommandUseErrorActionPreference = $false

function Write-Step($msg) { Write-Host "`n==> $msg" -ForegroundColor Cyan }
function Write-Ok($msg)   { Write-Host "[OK] $msg" -ForegroundColor Green }
function Write-Err($msg)  { Write-Host "[ERROR] $msg" -ForegroundColor Red }

function Invoke-Step {
  param(
    [Parameter(Mandatory)] [string]$Name,
    [Parameter(Mandatory)] [scriptblock]$Action
  )
  Write-Step $Name
  try {
    & $Action
  } catch {
    Write-Err "$Name failed: $($_.Exception.Message)"
    exit 1
  }
  if ($LASTEXITCODE -ne 0) {
    Write-Err "$Name failed (exit code $LASTEXITCODE)."
    exit $LASTEXITCODE
  }
  Write-Ok $Name
}

# ---- Resolve paths ----------------------------------------------------------
if ($env:BUSINESS_OS_REPO_ROOT) {
  $Root = $env:BUSINESS_OS_REPO_ROOT
} else {
  $Root = (Resolve-Path (Join-Path $PSScriptRoot '..\..\..')).Path
}
$CloudflareDir = Join-Path $Root 'cloudflare'
$FrontendDir = Join-Path $Root 'frontend'

if (-not (Test-Path $CloudflareDir)) {
  Write-Err "Cloudflare project not found at $CloudflareDir"
  exit 1
}

$HealthUrl = if ($env:BUSINESS_OS_HEALTH_URL) { $env:BUSINESS_OS_HEALTH_URL } else { 'https://admin.leangbeauty.com/health' }
$HealthTimeoutSec = if ($env:BUSINESS_OS_HEALTH_TIMEOUT_SEC) { [int]$env:BUSINESS_OS_HEALTH_TIMEOUT_SEC } else { 60 }

Write-Host "Business OS full automation (Cloudflare)" -ForegroundColor Yellow
Write-Host "Repo root:   $Root"
Write-Host "Health URL:  $HealthUrl"

# The frontend barcode stack requires Node 24+ (@zxing/library 0.22.x declares
# that engine). Fail before npm mutates node_modules so an older runtime cannot
# produce a half-installed release tree or a later, harder-to-diagnose build
# failure.
Invoke-Step "Check Node.js runtime (24+)" {
  $nodeCommand = Get-Command node -ErrorAction SilentlyContinue
  if (-not $nodeCommand) { throw "Node.js is not installed or is not on PATH." }
  $nodeVersion = (& node -p "process.versions.node").Trim()
  if ($LASTEXITCODE -ne 0 -or -not $nodeVersion) { throw "Could not read the Node.js version." }
  $nodeMajor = [int](($nodeVersion -split '\.')[0])
  if ($nodeMajor -lt 24) {
    throw "Node.js 24 or newer is required; found v$nodeVersion. Upgrade Node.js, reopen the terminal, and run again."
  }
  Write-Host "  Node.js v$nodeVersion" -ForegroundColor DarkGray
  $global:LASTEXITCODE = 0
}


# ---- 1. Remove known stray/archived files -----------------------------------
# Copying an updated repo over an EXISTING folder (unzip/tar-extract without
# wiping the destination first) only adds/overwrites files present in the
# archive -- it never deletes a file that a prior session removed, because
# that removal isn't "in" the new archive at all, it's an absence. This is
# exactly why `cloudflare/src/googleDrive.ts` (a byte-identical, unreferenced
# duplicate of `src/lib/googleDrive.ts`, archived to
# ops/old-archive/cloudflare-lib/googleDrive-stray-duplicate.ts) kept coming
# back and re-breaking `tsc --noEmit` even after being removed from the
# archive: the stray copy was never actually deleted from disk, just absent
# from what got copied in. This step deletes it again here so re-applying an
# update this same way can't resurrect it a third time. Safe by construction:
# only ever removes an exact relative path, never globs, and does nothing if
# the path is already gone.
$StaleFiles = @(
  'cloudflare\src\googleDrive.ts'
)
Invoke-Step "Remove known stray files" {
  foreach ($rel in $StaleFiles) {
    $full = Join-Path $Root $rel
    if (Test-Path $full) {
      Remove-Item $full -Force
      Write-Host "  removed stale file: $rel" -ForegroundColor DarkYellow
    }
  }
  $global:LASTEXITCODE = 0
}

# ---- 2. Install dependencies --------------------------------------------------
# `npm ci` reads only package-lock.json, so it fails loudly and immediately if
# package.json and the lockfile ever drift apart again (the concrete bug this
# fixes: @ffmpeg/ffmpeg was declared in package.json but missing from
# package-lock.json, so npm ci silently produced a node_modules without it and
# the failure only surfaced two steps later at typecheck). Falls back to
# `npm install` if there's no lockfile yet. Skippable with
# BUSINESS_OS_SKIP_INSTALL=1 for a repeat run against an already-fresh install.
# A dev server running against this same checkout will hold an open handle on
# a native .node binary (rollup's rollup.win32-x64-msvc.node is the one that
# actually bites), and Windows refuses to unlink a file that is in use. `npm
# ci` deletes node_modules wholesale before reinstalling, so it hits that
# first and dies with:
#
#   npm error code EPERM ... unlink '...\@rollup\rollup-win32-x64-msvc\rollup.win32-x64-msvc.node'
#
# The message blames antivirus or permissions, which sends you looking in
# entirely the wrong place -- the real cause is almost always a `vite` or
# `wrangler dev` (workerd) process still running from earlier. Rather than
# fail the whole release on it, stop those processes first, and if an EPERM
# still happens, say plainly what it means instead of leaving npm's
# misleading advice as the last word.
function Stop-LocalDevServers {
  $stopped = @()
  # workerd is `wrangler dev`'s actual runtime process and outlives the
  # wrangler wrapper, so it has to be named explicitly.
  foreach ($name in @('workerd')) {
    $procs = Get-Process -Name $name -ErrorAction SilentlyContinue
    foreach ($p in $procs) {
      try { Stop-Process -Id $p.Id -Force -ErrorAction Stop; $stopped += "$name (pid $($p.Id))" } catch {}
    }
  }
  # Node processes are only stopped when their command line shows they are a
  # dev server for THIS repo -- never a blanket `Stop-Process node`, which
  # would kill unrelated editors, language servers and any other project.
  #
  # Best-effort by design: Win32_Process.CommandLine reads as empty for
  # processes this session cannot inspect (confirmed on this machine -- every
  # node.exe came back with a null command line under a normal, non-elevated
  # shell), in which case this loop correctly stops nothing rather than
  # guessing. That is fine: the retry below does not depend on it. Verified
  # with a dev server deliberately left running -- `npm ci` fails EPERM on
  # esbuild.exe, while `npm install` completes with exit 0 and downgrades the
  # same EPERM to a non-fatal `npm warn cleanup`.
  $nodeProcs = Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue
  foreach ($p in $nodeProcs) {
    $cmd = [string]$p.CommandLine
    if (-not $cmd) { continue }
    $isDevServer = $cmd -match 'wrangler|\bvite\b'
    $isThisRepo  = $cmd -like "*$Root*"
    if ($isDevServer -and $isThisRepo) {
      try { Stop-Process -Id $p.ProcessId -Force -ErrorAction Stop; $stopped += "node (pid $($p.ProcessId))" } catch {}
    }
  }
  if ($stopped.Count -gt 0) {
    Write-Host "  stopped local dev server(s) holding node_modules: $($stopped -join ', ')" -ForegroundColor DarkYellow
    # Windows releases the handles asynchronously; without this the very next
    # unlink can still fail.
    Start-Sleep -Seconds 3
  }
}

function Install-Deps($Dir, $Label) {
  Invoke-Step "Install dependencies ($Label)" {
    Push-Location $Dir
    try {
      if (Test-Path (Join-Path $Dir 'package-lock.json')) {
        npm ci --no-audit --no-fund
      } else {
        npm install --no-audit --no-fund
      }
      if ($LASTEXITCODE -ne 0) {
        # One retry, after clearing the usual culprit. `npm install` rather
        # than `npm ci` for the retry: it reconciles an existing tree in
        # place instead of deleting it first, so it does not need to unlink
        # the very file that was locked.
        Write-Host "  npm exited $LASTEXITCODE -- checking for local dev servers holding node_modules..." -ForegroundColor DarkYellow
        Stop-LocalDevServers
        npm install --no-audit --no-fund
        if ($LASTEXITCODE -ne 0) {
          throw @"
npm could not update node_modules in $Dir.

If the error above is EPERM on a .node file, something still has that file
open. npm's own message suggests antivirus or permissions, but the usual
cause is a dev server running against this same folder -- `npm run dev`
(vite) or `wrangler dev` (workerd) in another terminal, or a preview started
by an editor. Close those and run this again.

To skip installing entirely on a repeat run: set BUSINESS_OS_SKIP_INSTALL=1
"@
        }
      }
    } finally {
      Pop-Location
    }
  }
}

if ($env:BUSINESS_OS_SKIP_INSTALL -eq '1') {
  Write-Host "Skipping dependency install (BUSINESS_OS_SKIP_INSTALL=1)" -ForegroundColor DarkGray
} else {
  Install-Deps $FrontendDir "frontend"
  Install-Deps $CloudflareDir "cloudflare"
}

# ---- 3. Full local pre-deploy verification ---------------------------------
# Reuse verify-local.ps1 as the single source of truth for release-blocking
# typechecks and pure-logic regression tests. Dependencies were installed in
# step 2 and the production build still happens in step 4, so skip those two
# duplicate operations inside the child verifier. A failed test exits non-zero
# here and stops the release BEFORE any remote D1 migration, secret write, or
# Worker deploy can occur.
$VerifyLocalScript = Join-Path $Root 'ops\scripts\powershell\verify-local.ps1'
if (-not (Test-Path $VerifyLocalScript)) {
  Write-Err "Local verification script not found at $VerifyLocalScript"
  exit 1
}
Invoke-Step "Pre-deploy verification (typechecks + regression tests)" {
  $previousSkipInstall = $env:BUSINESS_OS_SKIP_INSTALL
  $previousSkipBuild = $env:BUSINESS_OS_SKIP_BUILD
  try {
    $env:BUSINESS_OS_SKIP_INSTALL = '1'
    $env:BUSINESS_OS_SKIP_BUILD = '1'
    $PowerShellExe = (Get-Process -Id $PID).Path
    & $PowerShellExe -NoProfile -ExecutionPolicy Bypass -File $VerifyLocalScript
  } finally {
    $env:BUSINESS_OS_SKIP_INSTALL = $previousSkipInstall
    $env:BUSINESS_OS_SKIP_BUILD = $previousSkipBuild
  }
}

# ---- 4. Build frontend ------------------------------------------------------
Invoke-Step "Build frontend" {
  Push-Location $FrontendDir
  npm run build
  Pop-Location
}

# ---- 5. Apply pending operational D1 migrations -------------------------------
Invoke-Step "Apply remote D1 migrations (business-os)" {
  Push-Location $CloudflareDir
  npm run migrate:remote
  Pop-Location
}

# IMPORT_DB is a separate production D1 database with its own migrations_dir
# (migrations-import/). Skipping this step can deploy Worker code that expects a
# newer staging schema while business-os-import is still old. package.json's
# deploy:full already applies both databases; keep the one-click .bat pipeline
# equally complete.
# ---- 6. Apply pending import-staging D1 migrations ----------------------------
Invoke-Step "Apply remote D1 migrations (business-os-import)" {
  Push-Location $CloudflareDir
  npm run migrate:import:remote
  Pop-Location
}

# ---- 7. Push secrets from .dev.vars to Cloudflare ------------------------------
Invoke-Step "Sync secrets (.dev.vars -> Cloudflare)" {
  Push-Location $CloudflareDir
  npm run secrets:sync
  Pop-Location
}

# ---- 8. Deploy the Worker -------------------------------------------------------
# The one step -Plan changes. Both npm scripts run the same scripts/deploy.cjs
# through with-wrangler-auth.cjs; they differ only in the --config handed to
# wrangler, and those two configs differ in exactly four documented places (no
# [limits] block, two consumers at max_batch_size 1, PLAN_TIER = "free").
# cloudflare/scripts/test-wrangler-config-drift-pure.cjs is what keeps that
# list honest, so this step cannot quietly deploy a stale free config.
Invoke-Step "wrangler deploy ($Plan plan)" {
  Push-Location $CloudflareDir
  if ($Plan -eq 'free') { npm run deploy:free } else { npm run deploy }
  Pop-Location
}

# ---- 9. Live health check against the real Workers URL ------------------------
Write-Step "Health check: $HealthUrl (timeout ${HealthTimeoutSec}s)"
$deadline = (Get-Date).AddSeconds($HealthTimeoutSec)
$lastError = $null
$healthy = $false
while ((Get-Date) -lt $deadline) {
  try {
    $response = Invoke-RestMethod -Uri $HealthUrl -Method Get -TimeoutSec 10
    if ($response.status -eq 'ok') {
      Write-Ok "Health check passed - status=ok, version=$($response.version), time=$($response.time)"
      $healthy = $true
      break
    }
    $lastError = "Unexpected health response: $($response | ConvertTo-Json -Compress)"
  } catch {
    $lastError = $_.Exception.Message
  }
  Start-Sleep -Seconds 3
}

if (-not $healthy) {
  Write-Err "Health check against $HealthUrl did not report healthy within ${HealthTimeoutSec}s."
  if ($lastError) { Write-Err "Last error: $lastError" }
  Write-Err "The deploy step succeeded, but the live URL isn't confirmed healthy - check the Cloudflare dashboard/logs."
  exit 1
}

Write-Host "`nAll steps completed - Business OS is deployed and confirmed healthy at $HealthUrl" -ForegroundColor Green
exit 0
