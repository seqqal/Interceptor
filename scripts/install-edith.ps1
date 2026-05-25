# EDITH Browser Bridge — one-time installer (Windows)
#
# Single command that does everything:
#   1. Installs npm deps  (bun install)
#   2. Builds the Chrome extension  →  extension\dist\
#   3. Builds the server binary     →  dist\edith-bridge.exe
#   4. Generates the native messaging manifest
#   5. Registers it in the Windows registry (Chrome + Brave + Edge)
#
# After this runs the ONLY manual step is loading the extension in Chrome once.
# After that the server starts automatically every time Chrome opens.
#
# Usage — run from the Interceptor project root:
#   cd "C:\...\Interceptor"
#   powershell -ExecutionPolicy Bypass -File scripts\install-edith.ps1
$ErrorActionPreference = 'Stop'

$Root             = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$BinaryPath       = Join-Path $Root 'dist\edith-bridge.exe'
$TemplatePath     = Join-Path $Root 'native-messaging\com.edith.bridge.json'
$GeneratedDir     = Join-Path $Root 'native-messaging\.generated'
$GeneratedManifest = Join-Path $GeneratedDir 'com.edith.bridge.json'
$ExtensionDir     = Join-Path $Root 'extension\dist'

Set-Location $Root

# Check bun
$bun = Get-Command bun -ErrorAction SilentlyContinue
if (-not $bun) {
  Write-Host ""
  Write-Host "ERROR: bun not found." -ForegroundColor Red
  Write-Host "  Install from https://bun.sh then re-run this script."
  exit 1
}

# ── Step 1: Install dependencies ─────────────────────────────────────────────
Write-Host ""
Write-Host "==> Installing dependencies..."
bun install
Write-Host "    OK"

# ── Step 2: Build Chrome extension ───────────────────────────────────────────
Write-Host ""
Write-Host "==> Building Chrome extension..."
New-Item -ItemType Directory -Force -Path $ExtensionDir | Out-Null
bun build extension/src/background.ts      --outdir=$ExtensionDir --target=browser
bun build extension/src/net-buffer-content.ts --outdir=$ExtensionDir --target=browser
bun build extension/src/content.ts         --outdir=$ExtensionDir --target=browser
bun build extension/src/inject-net.ts      --outdir=$ExtensionDir --target=browser
bun build extension/src/inject-canvas.ts   --outdir=$ExtensionDir --target=browser
bun build extension/src/screenshot-runner.ts --outdir=$ExtensionDir --target=browser
bun build extension/src/offscreen.ts       --outfile="$ExtensionDir\offscreen.js"  --target=browser
bun build extension/src/popup.ts           --outfile="$ExtensionDir\popup.js"      --target=browser
Copy-Item extension/manifest.json  $ExtensionDir -Force
Copy-Item extension/offscreen.html $ExtensionDir -Force
Copy-Item extension/popup.html     $ExtensionDir -Force
if (Test-Path extension/icons) {
  Copy-Item extension/icons $ExtensionDir -Recurse -Force
}
Write-Host "    OK  $ExtensionDir"

# ── Step 3: Build server binary ───────────────────────────────────────────────
Write-Host ""
Write-Host "==> Building server binary..."
New-Item -ItemType Directory -Force -Path (Join-Path $Root 'dist') | Out-Null
bun build --compile "$Root\server\index.ts" --outfile $BinaryPath --target bun
Write-Host "    OK  Binary: $BinaryPath"

# ── Step 2: Generate manifest ─────────────────────────────────────────────────
Write-Host ""
Write-Host "==> Generating native messaging manifest..."
New-Item -ItemType Directory -Force -Path $GeneratedDir | Out-Null

# On Windows the path in the JSON must use forward slashes or escaped backslashes
$jsonPath = $BinaryPath -replace '\\', '/'
$template = Get-Content $TemplatePath -Raw
$manifest = $template -replace '__SERVER_PATH__', $jsonPath
$manifest | Set-Content -Path $GeneratedManifest -NoNewline -Encoding UTF8
Write-Host "    OK  Manifest: $GeneratedManifest"

# ── Step 3: Register in Windows registry ──────────────────────────────────────
Write-Host ""
Write-Host "==> Registering native messaging manifest in registry..."

$keys = @(
  'HKCU:\Software\Google\Chrome\NativeMessagingHosts\com.edith.bridge',
  'HKCU:\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\com.edith.bridge',
  'HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\com.edith.bridge'
)
$labels = @('Chrome', 'Brave', 'Edge')

for ($i = 0; $i -lt $keys.Length; $i++) {
  try {
    New-Item -Path $keys[$i] -Force | Out-Null
    Set-ItemProperty -Path $keys[$i] -Name '(default)' -Value $GeneratedManifest
    Write-Host "    OK  $($labels[$i]) -> $($keys[$i])"
  } catch {
    Write-Host "    SKIP $($labels[$i]) (browser may not be installed)"
  }
}

# ── Step 4: Extension install instructions ────────────────────────────────────
Write-Host ""
if (-not (Test-Path $ExtensionDir)) {
  Write-Host "==> Extension not built yet. Run first:"
  Write-Host "      bun run build"
  Write-Host ""
}

Write-Host '==> Last step — load the extension in Chrome / Brave / Edge:'
Write-Host ''
Write-Host '    1. Open   chrome://extensions   (or brave:// / edge://)'
Write-Host '    2. Enable Developer mode  (top-right toggle)'
Write-Host "    3. Click 'Load unpacked' -> select:"
Write-Host "       $ExtensionDir"
Write-Host ''
Write-Host '==> Done.'
Write-Host ''
Write-Host '    After loading the extension the bridge starts automatically.'
Write-Host '    No bun run server needed.'
Write-Host ''
Write-Host '    Swagger UI : http://localhost:3000/swagger'
Write-Host '    Health     : curl http://localhost:3000/health'
