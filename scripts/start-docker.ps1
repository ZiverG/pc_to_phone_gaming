[CmdletBinding()]
param(
  [switch]$Detached
)

$projectRoot = Split-Path -Parent $PSScriptRoot

# Choose the IPv4 address used by the Windows default route. This avoids Docker,
# WSL, VPN, and loopback adapters when the phone URL is generated.
$defaultRoute = Get-NetRoute -DestinationPrefix '0.0.0.0/0' -ErrorAction Stop |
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

$env:PUBLIC_URL = "http://${ipv4}:3000"
Write-Host "Phone address: $env:PUBLIC_URL" -ForegroundColor Cyan

$composeArgs = @('--context', 'desktop-linux', 'compose', 'up', '--build')
if ($Detached) { $composeArgs += '-d' }

Push-Location $projectRoot
try {
  & docker @composeArgs
} finally {
  Pop-Location
}
