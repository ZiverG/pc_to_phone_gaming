<#
  Makes the LAN Screen Controller reachable from your phone anywhere, through
  your tailnet. Safe to run again at any time (`npm run tailscale`); the Docker
  launcher runs it automatically.

  1. Checks that Tailscale is installed and signed in on this PC.
  2. Publishes http://127.0.0.1:<AppPort> inside your tailnet as
     https://<pc>.<tailnet>.ts.net with `tailscale serve`. This stays set up
     (same address every time); undo it with `tailscale serve reset`.
  3. Adds one firewall rule (Windows asks for permission once) so the phone can
     reach the STUN responder on UDP 3478 over Tailscale. Without it the page
     opens but video may not connect away from home.

  Returns [pscustomobject]@{ Ip; Url } (Url is $null until HTTPS is enabled for
  the tailnet), or nothing when Tailscale is not ready.
#>
[CmdletBinding()]
param(
  [int]$AppPort = 3000,
  [switch]$SkipFirewall
)

$ruleName = 'LAN Screen Controller STUN (Tailscale)'

function Find-TailscaleCli {
  $command = Get-Command tailscale -ErrorAction SilentlyContinue
  if ($command) { return $command.Source }
  $default = Join-Path $env:ProgramFiles 'Tailscale\tailscale.exe'
  if (Test-Path $default) { return $default }
  return $null
}

function Get-TailscaleJson([string]$Cli, [string[]]$Arguments) {
  $text = & $Cli @Arguments 2>$null | Out-String
  if ($LASTEXITCODE -ne 0 -or -not $text.Trim()) { return $null }
  try { return $text | ConvertFrom-Json } catch { return $null }
}

$cli = Find-TailscaleCli
if (-not $cli) {
  Write-Host 'Tailscale: not installed. Install it from https://tailscale.com/download to use the phone away from home.' -ForegroundColor Yellow
  return
}

$status = Get-TailscaleJson $cli @('status', '--json')
if (-not $status -or $status.BackendState -ne 'Running') {
  $state = if ($status) { $status.BackendState } else { 'not responding' }
  Write-Host "Tailscale: not connected ($state). To use the phone away from home, sign in from the Tailscale tray icon (Log in), then start again." -ForegroundColor Yellow
  return
}

$ip = @($status.Self.TailscaleIPs) | Where-Object { $_ -match '^\d+\.\d+\.\d+\.\d+$' } | Select-Object -First 1
$dnsName = ([string]$status.Self.DNSName).TrimEnd('.')
$url = $null

# --- 1. Publish the app inside the tailnet over HTTPS --------------------------------
if (-not $dnsName -or @($status.CertDomains | Where-Object { $_ }).Count -eq 0) {
  Write-Host 'Tailscale: HTTPS is not enabled for your tailnet yet (one-time step):' -ForegroundColor Yellow
  Write-Host '  open https://login.tailscale.com/admin/dns, make sure MagicDNS is on, and enable "HTTPS Certificates";' -ForegroundColor Yellow
  Write-Host '  then start again. Note: this records the PC''s tailnet name in public certificate-transparency logs.' -ForegroundColor Yellow
} else {
  $published = $false
  $serve = Get-TailscaleJson $cli @('serve', 'status', '--json')
  if ($serve -and $serve.Web) {
    foreach ($site in $serve.Web.PSObject.Properties) {
      $proxy = [string]$site.Value.Handlers.'/'.Proxy
      if ($site.Name -like '*:443' -and $proxy -match ":$AppPort(/|$)") { $published = $true }
    }
  }
  if (-not $published) {
    Write-Host "Tailscale: publishing the app in your tailnet as https://$dnsName ..." -ForegroundColor Cyan
    # ForEach-Object prints the CLI's messages as plain text (no PowerShell error formatting).
    & $cli serve --bg --https=443 "http://127.0.0.1:$AppPort" 2>&1 | ForEach-Object { "  $_" } | Out-Host
    $published = $LASTEXITCODE -eq 0
    if (-not $published) { Write-Host 'Tailscale: could not publish the app (see the message above).' -ForegroundColor Yellow }
  }
  if ($published) { $url = "https://$dnsName" }
}

# --- 2. Firewall rule for the STUN responder --------------------------------------------
if (-not $SkipFirewall -and -not (Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue)) {
  $node = (Get-Command node -ErrorAction SilentlyContinue).Source
  if (-not $node) {
    Write-Host 'Firewall: Node.js not found, so the STUN rule was not added.' -ForegroundColor Yellow
  } else {
    Write-Host 'Firewall: allowing phones on your tailnet to reach the STUN responder (UDP 3478, Tailscale addresses only).' -ForegroundColor Cyan
    Write-Host '          Windows will ask for permission once.' -ForegroundColor Cyan
    $command = "New-NetFirewallRule -DisplayName '$ruleName' -Description 'Lets phones on your tailnet reach the LAN Screen Controller STUN responder.' " +
      "-Direction Inbound -Action Allow -Protocol UDP -LocalPort 3478 -RemoteAddress 100.64.0.0/10 -Program '$node' -Profile Any | Out-Null"
    $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($command))
    try {
      Start-Process -FilePath powershell.exe -Verb RunAs -Wait -WindowStyle Hidden -ArgumentList "-NoProfile -ExecutionPolicy Bypass -EncodedCommand $encoded"
    } catch {
      # The permission prompt was declined.
    }
    if (Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue) {
      Write-Host 'Firewall: rule added.' -ForegroundColor Green
    } else {
      Write-Host 'Firewall: rule not added. The page opens over Tailscale, but video may not connect away from home. Run "npm run tailscale" to try again.' -ForegroundColor Yellow
    }
  }
}

if ($url) { Write-Host "Tailscale: phone address (anywhere): $url" -ForegroundColor Green }
[pscustomobject]@{ Ip = $ip; Url = $url }
