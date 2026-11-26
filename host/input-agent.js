/**
 * Windows-only companion for Docker deployments.
 *
 * It runs in the interactive Windows session and exposes a loopback-only HTTP
 * endpoint for the host browser. Each request is passed to input-bridge.ps1,
 * which performs the actual keyboard and mouse injection.
 */
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');

const PORT = Number(process.env.INPUT_AGENT_PORT || 3210);
const origins = new Set((process.env.INPUT_AGENT_ORIGINS || 'http://localhost:3000,http://127.0.0.1:3000')
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean));

if (process.platform !== 'win32') {
  console.error('The Windows input agent must run on the Windows host.');
  process.exit(1);
}

const bridge = spawn('powershell.exe', [
  '-NoProfile',
  '-ExecutionPolicy', 'Bypass',
  '-File', path.join(__dirname, 'input-bridge.ps1'),
], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });

let bridgeReady = true;
bridge.stdout.on('data', (data) => process.stdout.write(`[input bridge] ${data}`));
bridge.stderr.on('data', (data) => process.stderr.write(`[input bridge] ${data}`));
bridge.on('error', (error) => {
  bridgeReady = false;
  console.error(`Unable to start the Windows input bridge: ${error.message}`);
});
bridge.on('exit', (code) => {
  bridgeReady = false;
  console.error(`Windows input bridge stopped (${code ?? 'unknown'}).`);
});

function setCors(request, response) {
  const origin = request.headers.origin;
  if (origin && origins.has(origin)) {
    response.setHeader('Access-Control-Allow-Origin', origin);
    response.setHeader('Vary', 'Origin');
  }
  response.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  response.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

function originAllowed(request) {
  const origin = request.headers.origin;
  return !origin || origins.has(origin);
}

function sendJson(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify(value));
}

function validInput(event) {
  return event && typeof event === 'object' && ['key', 'pointer', 'mouse', 'wheel', 'gamepad'].includes(event.t);
}

const server = http.createServer((request, response) => {
  setCors(request, response);
  if (!originAllowed(request)) return sendJson(response, 403, { ok: false, error: 'Origin is not allowed.' });
  if (request.method === 'OPTIONS') return response.writeHead(204).end();
  if (request.method === 'GET' && request.url === '/health') {
    return sendJson(response, bridgeReady, { ok: bridgeReady });
  }
  if (request.method !== 'POST' || request.url !== '/input') return sendJson(response, 404, { ok: false });

  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk) => {
    body += chunk;
    if (body.length > 32_768) request.destroy();
  });
  request.on('end', () => {
    try {
      const event = JSON.parse(body);
      if (!validInput(event)) return sendJson(response, 400, { ok: false, error: 'Invalid input event.' });
      if (!bridgeReady || !bridge.stdin.writable) return sendJson(response, 503, { ok: false, error: 'Windows input bridge is unavailable.' });
      bridge.stdin.write(`${JSON.stringify(event)}\n`);
      return sendJson(response, 202, { ok: true });
    } catch {
      return sendJson(response, 400, { ok: false, error: 'Invalid JSON.' });
    }
  });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Windows input agent ready at http://127.0.0.1:${PORT}`);
  console.log(`Allowed browser origins: ${[...origins].join(', ')}`);
});

function stop() {
  server.close();
  bridge.stdin.end();
}
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
