# Moves the DueOra backend from this PC to the cloud, free, so the app keeps working when the PC is
# off (DECISIONS.md D42): Vercel runs the API, Neon (free Postgres) holds the data, GitHub Actions
# wakes the reminder worker every 15 minutes.
#
# Usage (from the repo root, once):  powershell -ExecutionPolicy Bypass -File scripts\move-to-cloud.ps1
#
# What it does, in order. It stops before changing anything the app uses if a step fails.
#  1. Signs in to Vercel (a browser window opens the first time) and creates/links the
#     "dueora-api" project.
#  2. Makes sure a Neon database is connected to the project (offers to add one, free).
#  3. Copies the server secrets from %USERPROFILE%\DueOraServer\server.env to Vercel. The same
#     ACCOUNT_REF_SECRET is required, or stored reference numbers could not be decrypted.
#  4. Backs up the SQLite file, creates the tables in Neon and copies all the data.
#  5. Deploys, checks /health, then points docs/api.json at the cloud and pushes it.
#     Installed phones switch by themselves within about 5 minutes. No new APK is needed.
#
# Stop scripts\start-server.ps1 (Ctrl+C) before running this, so no one writes during the copy.

param(
  [string]$Project = 'dueora-api',
  [string]$Scope = 'icyubahiro-jay-ps-projects',
  # Re-deploy and re-publish only; never copies data again.
  [switch]$SkipCopy
)

$ErrorActionPreference = 'Stop'
$Repo = Split-Path -Parent $PSScriptRoot
$Backend = Join-Path $Repo 'backend'
$Data = Join-Path $env:USERPROFILE 'DueOraServer'
$EnvFile = Join-Path $Data 'server.env'
$DbFile = Join-Path $Data 'dueora.db'

function Step($text) { Write-Host ''; Write-Host "==> $text" -ForegroundColor Cyan }
function Invoke-Vercel { & npx --yes vercel@latest @args --scope $Scope; if ($LASTEXITCODE -ne 0) { throw "vercel $($args -join ' ') failed" } }
function Read-EnvFile($path) {
  $map = @{}
  if (Test-Path $path) {
    foreach ($line in [IO.File]::ReadAllLines($path)) {
      if ($line -match '^\s*([A-Z0-9_]+)=(.*)$') { $map[$Matches[1]] = $Matches[2].Trim().Trim('"') }
    }
  }
  return $map
}

if (-not (Test-Path $EnvFile)) { throw "Not found: $EnvFile. This script moves the server that scripts\start-server.ps1 created." }
$serverEnv = Read-EnvFile $EnvFile

$listening = Get-NetTCPConnection -LocalPort 4000 -State Listen -ErrorAction SilentlyContinue
if ($listening -and -not $SkipCopy) { throw 'The PC server is still running on port 4000. Stop start-server.ps1 (Ctrl+C) first, then run this again.' }

Push-Location $Backend
try {
  Step 'Signing in to Vercel'
  & npx --yes vercel@latest whoami 2>$null | Out-Null
  if ($LASTEXITCODE -ne 0) { & npx --yes vercel@latest login; if ($LASTEXITCODE -ne 0) { throw 'Vercel sign-in failed' } }

  Step "Linking the Vercel project '$Project'"
  Invoke-Vercel link --yes --project $Project

  Step 'Checking the database connection'
  $pulled = Join-Path $Backend '.vercel\.env.cloud'
  Invoke-Vercel env pull $pulled --environment=production --yes
  $cloudEnv = Read-EnvFile $pulled
  if (-not ($cloudEnv['DATABASE_URL'] -match '^postgres')) {
    Write-Host 'No database yet. Adding a free Neon Postgres database to the project.'
    Write-Host 'Pick the Free plan and the Frankfurt region (aws-eu-central-1) when asked.'
    & npx --yes vercel@latest integration add neon --scope $Scope
    Invoke-Vercel env pull $pulled --environment=production --yes
    $cloudEnv = Read-EnvFile $pulled
  }
  if (-not ($cloudEnv['DATABASE_URL'] -match '^postgres')) {
    Write-Host ''
    Write-Host 'Still no DATABASE_URL. Add the database in the browser, then run this script again:' -ForegroundColor Yellow
    Write-Host "  https://vercel.com/$Scope/$Project/stores  ->  Create Database  ->  Neon  ->  Free  ->  Connect"
    exit 1
  }
  $directUrl = if ($cloudEnv['DATABASE_URL_UNPOOLED']) { $cloudEnv['DATABASE_URL_UNPOOLED'] } else { $cloudEnv['DATABASE_URL'] }

  Step 'Copying the server settings to Vercel'
  if (-not $serverEnv['CLOUD_CRON_SECRET']) {
    $cron = node -e "process.stdout.write(require('crypto').randomBytes(32).toString('base64url'))"
    Add-Content -Path $EnvFile -Value "CLOUD_CRON_SECRET=$cron"
    $serverEnv['CLOUD_CRON_SECRET'] = $cron
  }
  $settings = [ordered]@{
    NODE_ENV           = 'production'
    SERVERLESS         = 'true'
    APP_URL            = $(if ($serverEnv['APP_URL']) { $serverEnv['APP_URL'] } else { 'dueora://' })
    LOG_LEVEL          = 'info'
    JWT_ACCESS_SECRET  = $serverEnv['JWT_ACCESS_SECRET']
    ACCOUNT_REF_SECRET = $serverEnv['ACCOUNT_REF_SECRET']
    CRON_SECRET        = $serverEnv['CLOUD_CRON_SECRET']
    RESEND_API_KEY     = $serverEnv['RESEND_API_KEY']
    EMAIL_FROM         = $serverEnv['EMAIL_FROM']
    GEMINI_API_KEY     = $serverEnv['GEMINI_API_KEY']
    EXPO_ACCESS_TOKEN  = $serverEnv['EXPO_ACCESS_TOKEN']
    SENTRY_DSN         = $serverEnv['SENTRY_DSN']
  }
  if (-not $settings.JWT_ACCESS_SECRET -or -not $settings.ACCOUNT_REF_SECRET) { throw "server.env has no JWT_ACCESS_SECRET or ACCOUNT_REF_SECRET" }
  foreach ($key in $settings.Keys) {
    $value = $settings[$key]
    if (-not $value) { continue }
    & npx --yes vercel@latest env rm $key production --yes --scope $Scope 2>$null | Out-Null
    $value | & npx --yes vercel@latest env add $key production --scope $Scope | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Could not set $key on Vercel" }
    Write-Host "  set $key"
  }

  if (-not $SkipCopy) {
    Step 'Backing up the SQLite file'
    if (-not (Test-Path $DbFile)) { throw "Not found: $DbFile" }
    $backup = Join-Path $Data ("backups\dueora-before-cloud-{0}.db" -f (Get-Date -Format 'yyyyMMdd-HHmmss'))
    New-Item -ItemType Directory -Force (Split-Path $backup) | Out-Null
    Copy-Item $DbFile $backup
    Write-Host "  $backup"

    Step 'Creating the tables in Neon'
    $env:PRISMA_SCHEMA = 'prisma/postgres/schema.prisma'
    $env:PRISMA_MIGRATIONS = 'prisma/postgres/migrations'
    $env:DATABASE_URL = $directUrl
    node node_modules/prisma/build/index.js migrate deploy
    if ($LASTEXITCODE -ne 0) { throw 'Migrations failed' }

    Step 'Copying the data (one transaction; nothing is written if it fails)'
    node scripts/copy-sqlite-to-postgres.mjs --from $DbFile --to $directUrl
    if ($LASTEXITCODE -ne 0) { throw 'The copy failed; the PC server and its data are unchanged.' }
    Remove-Item Env:PRISMA_SCHEMA, Env:PRISMA_MIGRATIONS, Env:DATABASE_URL
    # Put the SQLite Prisma client back for local development and tests.
    node node_modules/prisma/build/index.js generate | Out-Null
  }

  Step 'Deploying to Vercel'
  $deployUrl = (& npx --yes vercel@latest deploy --prod --yes --scope $Scope | Select-Object -Last 1).Trim()
  if ($LASTEXITCODE -ne 0 -or -not $deployUrl) { throw 'Deployment failed; see the Vercel build log.' }
  Write-Host "  $deployUrl"

  Step 'Finding the public address'
  $inspect = (& npx --yes vercel@latest inspect $deployUrl --scope $Scope 2>&1 | Out-String)
  $candidates = @([regex]::Matches($inspect, 'https://[a-z0-9.-]+\.vercel\.app') | ForEach-Object { $_.Value } | Sort-Object Length -Unique)
  $candidates += "https://$Project.vercel.app"
  $apiUrl = $null
  foreach ($c in ($candidates | Select-Object -Unique)) {
    try {
      $h = Invoke-RestMethod -Uri "$c/health" -TimeoutSec 60
      if ($h.status -eq 'ok') { $apiUrl = $c; break }
    } catch { }
  }
  if (-not $apiUrl) { throw "No public address answered /health. Checked: $($candidates -join ', '). docs/api.json was not changed." }
  Write-Host "  $apiUrl/health is ok"
} finally {
  Pop-Location
}

Step 'Pointing the app at the cloud'
$ErrorActionPreference = 'Continue'
$updated = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
$apiJson = Join-Path $Repo 'docs\api.json'
[IO.File]::WriteAllText($apiJson, "{`n  `"apiUrl`": `"$apiUrl`",`n  `"cloud`": true,`n  `"updatedAt`": `"$updated`"`n}`n")
Push-Location $Repo
git add docs/api.json
git commit --only docs/api.json -m "chore: server address $apiUrl (cloud)" | Out-Null
git push origin HEAD:main 2>&1 | Out-Null
if ($LASTEXITCODE -ne 0) { Write-Warning 'Could not push docs/api.json. Push it by hand; phones keep the old address until then.' }
Pop-Location

Write-Host ''
Write-Host "Done. DueOra now runs at $apiUrl - the PC can be switched off." -ForegroundColor Green
Write-Host 'Reminders: GitHub Actions calls the server every 15 minutes (.github/workflows/reminders.yml).'
Write-Host "Optional: add the repository secret CRON_SECRET = the CLOUD_CRON_SECRET line in $EnvFile."
Write-Host 'Do not start scripts\start-server.ps1 again: it now refuses while the cloud is in use.'
