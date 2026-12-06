/**
 * Small helpers for running over Tailscale.
 *
 * - tailscaleIPv4(): this PC's Tailscale address (100.64.0.0/10), read from
 *   the network interfaces; the TAILSCALE_IP env variable overrides it (Docker
 *   passes it in, because a container can't see the host's interfaces).
 * - tailscaleUrl(): the https://<pc>.<tailnet>.ts.net address that `tailscale
 *   serve` publishes for this app (TAILSCALE_URL env overrides it).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const CACHE_MS = 10_000;

function isTailscaleIPv4(address) {
  const parts = String(address).split('.').map(Number);
  return parts.length === 4 && parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) && parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127;
}

function tailscaleIPv4() {
  if (process.env.TAILSCALE_IP) return process.env.TAILSCALE_IP;
  for (const addresses of Object.values(os.networkInterfaces())) {
    for (const address of addresses || []) {
      const ipv4 = address.family === 'IPv4' || address.family === 4;
      if (ipv4 && !address.internal && isTailscaleIPv4(address.address)) return address.address;
    }
  }
  return null;
}

function findCli() {
  const candidates = [process.env.TAILSCALE_CLI];
  if (process.platform === 'win32') candidates.push(path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Tailscale', 'tailscale.exe'));
  else candidates.push('/usr/bin/tailscale', '/usr/local/bin/tailscale');
  return candidates.find((candidate) => candidate && fs.existsSync(candidate)) || 'tailscale';
}

function runCliJson(args, timeoutMs = 4000) {
  return new Promise((resolve) => {
    execFile(findCli(), args, { timeout: timeoutMs, windowsHide: true }, (error, stdout) => {
      if (error) return resolve(null);
      try {
        resolve(JSON.parse(stdout));
      } catch {
        resolve(null);
      }
    });
  });
}

/**
 * Finds the HTTPS site that proxies to this app in `tailscale serve status --json`:
 * { "Web": { "<pc>.<tailnet>.ts.net:443": { "Handlers": { "/": { "Proxy": "http://127.0.0.1:3000" } } } } }
 */
function serveUrlFromConfig(config, appPort) {
  for (const [hostPort, site] of Object.entries(config?.Web || {})) {
    const proxy = String(site?.Handlers?.['/']?.Proxy || '');
    if (hostPort.endsWith(':443') && new RegExp(`:${appPort}(/|$)`).test(proxy)) return `https://${hostPort.slice(0, -4)}`;
  }
  return null;
}

let cachedUrl = { at: 0, value: null };

/** The HTTPS address `tailscale serve` publishes for this app on `appPort`, or null. */
async function tailscaleUrl(appPort) {
  if (process.env.TAILSCALE_URL) return process.env.TAILSCALE_URL.replace(/\/$/, '');
  if (Date.now() - cachedUrl.at < CACHE_MS) return cachedUrl.value;
  const value = serveUrlFromConfig(await runCliJson(['serve', 'status', '--json']), appPort);
  cachedUrl = { at: Date.now(), value };
  return value;
}

module.exports = { isTailscaleIPv4, tailscaleIPv4, tailscaleUrl, serveUrlFromConfig };
