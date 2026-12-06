[CmdletBinding()]
param(
  [switch]$Detached,
  # Folder holding cert.pem and key.pem. When both exist, the app runs with HTTPS.
  [string]$CertDir,
  # Skip starting the Windows input agent (phone input will not reach Windows).
  [switch]$NoAgent,
  # Skip the Tailscale setup (the phone then only works on the same Wi-Fi).
  [switch]$NoTailscale
)

$projectRoot = Split-Path -Parent $PSScriptRoot
if (-not $CertDir) { $CertDir = Join-Path $projectRoot 'certs' }
$CertDir = [System.IO.Path]::GetFullPath($CertDir)
$agentHealthUrl = 'http://127.0.0.1:3210/health'

function Test-AgentHealth {
  try {
    $response = Invoke-WebRequest -Uri $agentHealthUrl -UseBasicParsing -TimeoutSec 2
    return $response.StatusCode -eq 200
  } catch {
    return $false
  }
}

# Docker's Linux container cannot inject keyboard/mouse input into Windows, so the
# Windows input agent must run on this PC. Start it in its own window unless it
# is already running.
function Start-InputAgent {
  if (Test-AgentHealth) {
    Write-Host 'Windows input agent: already running.' -ForegroundColor Green
    return $null
  }
  $node = (Get-Command node -ErrorAction SilentlyContinue).Source
  if (-not $node) {
    throw 'Node.js was not found. Install Node.js 18+ on Windows: the Windows input agent needs it to pass phone input to the PC.'
  }
  if (-not (Test-Path (Join-Path $projectRoot 'node_modules\socket.io'))) {
    Write-Host 'Installing Node dependencies for the Windows input agent...' -ForegroundColor Cyan
    Push-Location $projectRoot
    try {
      # Out-Host keeps npm's output out of this function's return value.
      & npm install --omit=dev | Out-Host
      if ($LASTEXITCODE -ne 0) { throw 'npm install failed; the Windows input agent cannot start.' }
    } finally {
      Pop-Location
    }
  }

  Write-Host 'Starting the Windows input agent in its own window...' -ForegroundColor Cyan
  $agent = Start-Process -FilePath $node -ArgumentList 'host/input-agent.js' -WorkingDirectory $projectRoot -PassThru
  $deadline = (Get-Date).AddSeconds(25)
  while (-not (Test-AgentHealth)) {
    if ($agent.HasExited) {
      throw "The Windows input agent exited (code $($agent.ExitCode)). Run 'npm run agent' in this folder to see the error."
    }
    if ((Get-Date) -gt $deadline) {
      Write-Warning 'The Windows input agent has not reported ready yet; check its window. The host page connects as soon as it is ready.'
      return $agent
    }
    Start-Sleep -Milliseconds 500
  }
  Write-Host 'Windows input agent: ready.' -ForegroundColor Green
  return $agent
}

# Choose the IPv4 address used by the Windows default route. This avoids Docker,
# WSL, VPN, and loopback adapters when the phone URL is generated.
$defaultRoute = Get-NetRoute -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue |
  Where-Object { $_.NextHop -ne '0.0.0.0' } |
  Sort-Object RouteMetric, InterfaceMetric |
  Select-Object -First 1

if (-not $defaultRoute) {
  throw 'No active IPv4 default route was found. Connect this PC to Wi-Fi or Ethernet, then try again.'
}

$ipv4 = Get-NetIPAddress -InterfaceIndex $defaultRoute.InterfaceIndex -AddressFamily IPv4 -ErrorAction Stop |
  Where-Object { $_.IPAddress -notlike '169.254.*' } |
  Select-Object -First 1 -ExpandProperty IPAddress

if (-not $ipv4) {
  throw 'No usable IPv4 address was found on the active network adapter.'
}

$useHttps = (Test-Path (Join-Path $CertDir 'cert.pem')) -and (Test-Path (Join-Path $CertDir 'key.pem'))
$scheme = if ($useHttps) { 'https' } else { 'http' }

# Tailscale: publish the app in the tailnet so the phone also works away from home.
$tailscale = $null
if (-not $NoTailscale) {
  try {
    $tailscale = & (Join-Path $PSScriptRoot 'tailscale-setup.ps1') -AppPort 3000
  } catch {
    Write-Warning "Tailscale setup failed: $($_.Exception.Message)"
  }
}

$agentProcess = $null
if ($NoAgent) {
  Write-Warning 'Skipping the Windows input agent (-NoAgent): phone input will not reach Windows until you run "npm run agent".'
} else {
  $agentProcess = Start-InputAgent
}

# Set the Compose variables for this run only, then restore the caller's
# environment so a later `npm start` in the same terminal is unaffected.
$names = @('PUBLIC_URL', 'HTTPS_KEY', 'HTTPS_CERT', 'CERT_DIR', 'TAILSCALE_IP', 'TAILSCALE_URL')
$saved = @{}
foreach ($name in $names) { $saved[$name] = [Environment]::GetEnvironmentVariable($name, 'Process') }

$env:PUBLIC_URL = "${scheme}://${ipv4}:3000"
$env:CERT_DIR = $CertDir
if ($useHttps) {
  $env:HTTPS_KEY = '/certs/key.pem'
  $env:HTTPS_CERT = '/certs/cert.pem'
} else {
  Remove-Item Env:HTTPS_KEY, Env:HTTPS_CERT -ErrorAction SilentlyContinue
}
# The container can't see this PC's Tailscale adapter, so pass what it needs.
Remove-Item Env:TAILSCALE_IP, Env:TAILSCALE_URL -ErrorAction SilentlyContinue
if ($tailscale -and $tailscale.Ip) { $env:TAILSCALE_IP = $tailscale.Ip }
if ($tailscale -and $tailscale.Url) { $env:TAILSCALE_URL = $tailscale.Url }

Write-Host ''
Write-Host "On this PC open:                ${scheme}://localhost:3000" -ForegroundColor Cyan
Write-Host "On the phone (same Wi-Fi):      $env:PUBLIC_URL" -ForegroundColor Cyan
if ($env:TAILSCALE_URL) {
  Write-Host "On the phone (anywhere):        $env:TAILSCALE_URL   (Tailscale on, same account)" -ForegroundColor Cyan
} elseif (-not $NoTailscale) {
  Write-Host 'On the phone (anywhere):        not available yet - see the Tailscale messages above.' -ForegroundColor Yellow
}
if (-not $useHttps) {
  Write-Host 'HTTPS is off (no cert.pem/key.pem found). Bluetooth controllers on the phone may not be detected.' -ForegroundColor Yellow
}
Write-Host ''

$composeArgs = @('--context', 'desktop-linux', 'compose', 'up', '--build')
if ($Detached) { $composeArgs += '-d' }

Push-Location $projectRoot
try {
  & docker @composeArgs
} finally {
  Pop-Location
  foreach ($name in $names) { [Environment]::SetEnvironmentVariable($name, $saved[$name], 'Process') }
  if ($agentProcess -and -not $agentProcess.HasExited) {
    if ($Detached) {
      Write-Host 'The Windows input agent keeps running in its own window. Close that window to stop it.' -ForegroundColor Cyan
    } else {
      # Closing stdin of its input bridge releases any held keys before it exits.
      Stop-Process -Id $agentProcess.Id -ErrorAction SilentlyContinue
      Write-Host 'Stopped the Windows input agent.' -ForegroundColor Cyan
    }
  }
}
