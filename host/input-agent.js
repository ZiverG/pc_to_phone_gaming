/**
 * Windows input agent (required for Docker, optional for native runs).
 *
 * Runs in the interactive Windows session and listens only on 127.0.0.1. The
 * PC host page connects with Socket.IO, which keeps input ordered over one
 * persistent connection, and each event is handed to input-bridge.ps1.
 *
 * Only pages served by this app on this PC may connect: origins whose host is
 * localhost or one of this PC's own IP addresses, on the app port (APP_PORT,
 * default 3000). INPUT_AGENT_ORIGINS adds exact origins (comma-separated).
 */
const http = require('http');
const os = require('os');
const { Server } = require('socket.io');
const { InputBridge, bridgeSupported } = require('./bridge-process');

const PORT = Number(process.env.INPUT_AGENT_PORT || 3210);
const APP_PORT = String(process.env.APP_PORT || 3000);
const extraOrigins = new Set((process.env.INPUT_AGENT_ORIGINS || '')
  .split(',')
  .map((origin) => origin.trim().replace(/\/$/, ''))
  .filter(Boolean));

process.title = 'LAN Screen Controller - Windows input agent';

if (!bridgeSupported()) {
  console.error('The Windows input agent must run on the Windows host.');
  process.exit(1);
}

function thisPcHosts() {
  const hosts = new Set(['localhost', '127.0.0.1', '[::1]']);
  for (const addresses of Object.values(os.networkInterfaces())) {
    for (const address of addresses || []) {
      if (address.family === 'IPv4') hosts.add(address.address);
    }
  }
  return hosts;
}

/** Checked on every connection, so a changed Wi-Fi address is picked up without a restart. */
function originAllowed(origin) {
  if (typeof origin !== 'string') return false;
  if (extraOrigins.has(origin)) return true;
  let url;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  const port = url.port || (url.protocol === 'https:' ? '443' : '80');
  return (url.protocol === 'http:' || url.protocol === 'https:') && port === APP_PORT && thisPcHosts().has(url.hostname);
}

const bridge = new InputBridge({ log: console });
bridge.ready.then(() => console.log(`Windows input bridge is ready${bridge.dryRun ? ' (DRY RUN: nothing will be injected)' : ''}.`), () => {});
bridge.on('stopped', () => {
  console.error('Restart `npm run agent` to restore Windows controls.');
  process.exitCode = 1;
  shutdown();
});

const server = http.createServer((request, response) => {
  if (request.method === 'GET' && request.url === '/health') {
    const ok = bridge.isReady();
    response.writeHead(ok ? 200 : 503, { 'Content-Type': 'application/json' });
    return response.end(JSON.stringify({ ok, dryRun: bridge.dryRun }));
  }
  response.writeHead(404, { 'Content-Type': 'application/json' });
  return response.end(JSON.stringify({ ok: false }));
});

const io = new Server(server, {
  serveClient: false,
  transports: ['websocket'],
  cors: { origin: (origin, callback) => callback(null, originAllowed(origin)) },
  // Browsers always send Origin on WebSocket upgrades; reject any page that is
  // not this app opened on this PC (this also blocks other websites).
  allowRequest: (request, callback) => {
    const allowed = originAllowed(request.headers.origin);
    if (!allowed) console.warn(`Refused a connection from origin ${request.headers.origin || '(none)'}.`);
    callback(null, allowed);
  },
});

bridge.on('problem', (problem) => io.emit('bridge-problem', problem));

io.on('connection', (socket) => {
  console.log(`Host page connected (${socket.handshake.headers.origin}).`);
  socket.on('input', (event) => {
    bridge.send(event);
  });
  socket.on('monitors', async (ack) => {
    if (typeof ack !== 'function') return;
    const list = await bridge.refreshMonitors();
    ack({ ok: bridge.isReady(), list, dryRun: bridge.dryRun });
  });
  socket.on('nudge', async (ack) => {
    if (typeof ack === 'function') ack(await bridge.nudge());
  });
  socket.on('disconnect', () => {
    bridge.reset();
    console.log('Host page disconnected; released any held keys and buttons.');
  });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Windows input agent ready at http://127.0.0.1:${PORT}`);
  console.log(`Accepting the host page from localhost or this PC's addresses on port ${APP_PORT}${extraOrigins.size ? `, plus ${[...extraOrigins].join(', ')}` : ''}.`);
  console.log('Keep this window open while using the phone remote.');
});

let stopping = false;
function shutdown() {
  if (stopping) return;
  stopping = true;
  io.close();
  bridge.stop();
  // Give the bridge a moment to release held input, then exit regardless.
  setTimeout(() => process.exit(), 1500).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
