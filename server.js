const path = require('path');
const http = require('http');
const https = require('https');
const fs = require('fs');
const crypto = require('crypto');
const os = require('os');
const express = require('express');
const { Server } = require('socket.io');
const { InputBridge, bridgeSupported } = require('./host/bridge-process');
const { isTailscaleIPv4, tailscaleIPv4, tailscaleUrl } = require('./host/tailscale');
const { StunResponder, STUN_PORT } = require('./host/stun-server');

/** Minimal .env support (no dependency). Real environment variables win. */
function loadEnvFile(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return;
  }
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const match = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!match) continue;
    let value = match[2];
    if (/^(['"]).*\1$/.test(value)) value = value.slice(1, -1);
    else value = value.replace(/\s+#.*$/, '');
    if (process.env[match[1]] === undefined) process.env[match[1]] = value;
  }
}
loadEnvFile(path.join(__dirname, '.env'));

const PORT = Number(process.env.PORT || 3000);
const GRACE_MS = 30_000;
const JOIN_ATTEMPTS_PER_MINUTE = 10;
const app = express();
const keyPath = process.env.HTTPS_KEY || '';
const certPath = process.env.HTTPS_CERT || '';
if (Boolean(keyPath) !== Boolean(certPath)) {
  throw new Error('Set both HTTPS_KEY and HTTPS_CERT, or neither one.');
}
const usingHttps = Boolean(keyPath && certPath);
const scheme = usingHttps ? 'https' : 'http';
const server = usingHttps
  ? https.createServer({ key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) }, app)
  : http.createServer(app);
const io = new Server(server, {
  cors: { origin: false },
  transports: ['websocket', 'polling'],
});

app.use(express.static(path.join(__dirname, 'public')));

function lanUrls() {
  if (process.env.PUBLIC_URL) return [process.env.PUBLIC_URL.replace(/\/$/, '')];
  const urls = [];
  for (const addresses of Object.values(os.networkInterfaces())) {
    for (const address of addresses || []) {
      // Skip link-local and Tailscale addresses: phones reach Tailscale through `tailscale serve`.
      const usable = address.family === 'IPv4' && !address.internal && !address.address.startsWith('169.254.') && !isTailscaleIPv4(address.address);
      if (usable) urls.push(`${scheme}://${address.address}:${PORT}`);
    }
  }
  return urls;
}

app.get('/api/network', async (_req, res) => {
  res.json({ urls: lanUrls(), tailscale: await tailscaleUrl(PORT) });
});

/**
 * ICE servers for both browsers. Over Tailscale they ask the STUN responder on
 * the PC's Tailscale address, which lets WebRTC connect directly across the
 * tailnet; without Tailscale the list is empty and only the LAN is used.
 */
app.get('/api/rtc-config', (_req, res) => {
  const ip = tailscaleIPv4();
  res.set('Cache-Control', 'no-store');
  res.json({ iceServers: ip ? [{ urls: `stun:${ip}:${STUN_PORT}` }] : [] });
});

// --- Built-in Windows input bridge (native runs only) --------------------------

let inputBridge = null;
// BUILTIN_INPUT_BRIDGE=0 forces agent-only mode (as under Docker).
const builtinBridgeEnabled = bridgeSupported() && process.env.BUILTIN_INPUT_BRIDGE !== '0';

/** Sends an event to every host page opened on this PC. */
function notifyLocalHosts(event, payload) {
  for (const socket of io.sockets.sockets.values()) {
    if (socket.data.role === 'host' && socket.data.local) socket.emit(event, payload);
  }
}

async function startInputBridge() {
  const alreadyRunning = Boolean(inputBridge?.alive);
  if (!alreadyRunning) {
    const bridge = new InputBridge({ log: console });
    bridge.on('problem', (problem) => notifyLocalHosts('bridge-problem', problem));
    bridge.on('stopped', (error) => {
      if (inputBridge !== bridge) return;
      inputBridge = null;
      notifyLocalHosts('bridge-stopped', { message: error.message });
    });
    inputBridge = bridge;
  }
  const bridge = inputBridge;
  try {
    await bridge.ready;
  } catch (error) {
    return { ok: false, reason: 'bridge-failed', error: error.message };
  }
  return { ok: true, alreadyRunning, monitors: bridge.monitors, dryRun: bridge.dryRun };
}

/**
 * Connections relayed by a proxy on this PC (`tailscale serve`) arrive from
 * 127.0.0.1 but come from another device; the proxy marks them with headers.
 */
function viaProxy(headers = {}) {
  return Boolean(headers['x-forwarded-for'] || headers['tailscale-user-login'] || headers['tailscale-headers-info'] || headers.forwarded);
}

/** The device's own address, also for connections relayed by `tailscale serve`. */
function clientAddress(socket) {
  const forwarded = String(socket.handshake.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return forwarded || socket.handshake.address;
}

/** True for loopback and for this PC's own addresses (the PC's browser opening the LAN URL). */
function isLocalAddress(address = '') {
  const ip = address.startsWith('::ffff:') ? address.slice(7) : address;
  if (ip === '::1' || ip.startsWith('127.')) return true;
  for (const addresses of Object.values(os.networkInterfaces())) {
    for (const entry of addresses || []) {
      if (entry.address === ip) return true;
    }
  }
  return false;
}

// --- Rooms -------------------------------------------------------------------------

/**
 * Rooms live only in memory. Each role slot is { id, token, timer }:
 * `id` is the current socket (null while it reconnects during the grace
 * period), and `token` lets that same device resume its slot.
 */
const rooms = new Map();
const failedJoins = new Map();

function normaliseCode(value) {
  return String(value || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
}

function createCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 6; i += 1) code += alphabet[crypto.randomInt(alphabet.length)];
  return code;
}

function uniqueCode() {
  let code = createCode();
  while (rooms.has(code)) code = createCode();
  return code;
}

function newSlot(socket) {
  return { id: socket.id, token: crypto.randomBytes(16).toString('hex'), timer: null };
}

function tokensMatch(expected, given) {
  if (typeof given !== 'string' || given.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(given));
}

function otherRole(role) {
  return role === 'host' ? 'remote' : 'host';
}

function notifyCounterpart(room, role, event) {
  const other = room[otherRole(role)];
  if (other?.id) io.to(other.id).emit(event);
}

function attach(socket, code, role) {
  socket.data.roomCode = code;
  socket.data.role = role;
  socket.join(code);
}

/** Frees a role slot for good and tells the other side. */
function releaseSlot(code, role) {
  const room = rooms.get(code);
  const slot = room?.[role];
  if (!slot) return;
  clearTimeout(slot.timer);
  room[role] = null;
  notifyCounterpart(room, role, 'peer-left');
  if (!room.host && !room.remote) rooms.delete(code);
}

/**
 * Detaches a socket from its room. With `grace`, the slot is held so the same
 * device can resume after a brief signaling drop; otherwise it is freed now.
 */
function detach(socket, { grace }) {
  const { roomCode: code, role } = socket.data;
  if (!code || !role) return;
  socket.data.roomCode = null;
  socket.data.role = null;
  socket.leave(code);

  const room = rooms.get(code);
  const slot = room?.[role];
  if (!slot || slot.id !== socket.id) return;
  if (role === 'host' && socket.data.local) inputBridge?.reset();
  if (!grace) {
    releaseSlot(code, role);
    return;
  }
  slot.id = null;
  notifyCounterpart(room, role, 'peer-paused');
  slot.timer = setTimeout(() => releaseSlot(code, role), GRACE_MS);
}

function joinLimited(ip) {
  const entry = failedJoins.get(ip);
  if (!entry) return false;
  if (Date.now() > entry.resetAt) {
    failedJoins.delete(ip);
    return false;
  }
  return entry.count >= JOIN_ATTEMPTS_PER_MINUTE;
}

function recordFailedJoin(ip) {
  const now = Date.now();
  const entry = failedJoins.get(ip);
  if (!entry || now > entry.resetAt) failedJoins.set(ip, { count: 1, resetAt: now + 60_000 });
  else entry.count += 1;
}

function reply(ack, value) {
  if (typeof ack === 'function') ack(value);
}

io.on('connection', (socket) => {
  // Only the PC's own browser may drive the built-in bridge. Phones (and any
  // other LAN device) arrive from another address and are refused, whatever
  // role they claim. Under Docker the built-in bridge is unavailable, so the
  // host page uses the Windows input agent instead. Phones relayed by
  // `tailscale serve` arrive from 127.0.0.1 but carry proxy headers.
  socket.data.local = isLocalAddress(socket.handshake.address) && !viaProxy(socket.handshake.headers);

  socket.on('host:create', (ack) => {
    detach(socket, { grace: false });
    const code = uniqueCode();
    const room = { host: newSlot(socket), remote: null };
    rooms.set(code, room);
    attach(socket, code, 'host');
    reply(ack, { ok: true, code, token: room.host.token });
  });

  socket.on('remote:join', (rawCode, ack) => {
    detach(socket, { grace: false });
    const ip = clientAddress(socket);
    if (joinLimited(ip)) return reply(ack, { ok: false, error: 'Too many attempts. Wait a minute, then try again.' });
    const code = normaliseCode(rawCode);
    const room = rooms.get(code);
    if (!room || !room.host) {
      recordFailedJoin(ip);
      return reply(ack, { ok: false, error: 'That PC pairing code is not available.' });
    }
    if (room.remote?.id) return reply(ack, { ok: false, error: 'A phone is already connected to that PC.' });
    // A remote slot waiting out its grace period (e.g. the phone reloaded the
    // page) can be taken over by a fresh join with the right code.
    if (room.remote) clearTimeout(room.remote.timer);

    room.remote = newSlot(socket);
    attach(socket, code, 'remote');
    if (room.host.id) io.to(room.host.id).emit('remote-ready');
    reply(ack, { ok: true, token: room.remote.token });
  });

  socket.on('session:resume', (payload, ack) => {
    const { code: rawCode, role, token } = payload && typeof payload === 'object' ? payload : {};
    const code = normaliseCode(rawCode);
    const room = rooms.get(code);
    const slot = role === 'host' || role === 'remote' ? room?.[role] : null;
    if (!slot || !tokensMatch(slot.token, token)) return reply(ack, { ok: false });

    if (socket.data.roomCode !== code || socket.data.role !== role) detach(socket, { grace: false });
    if (slot.id && slot.id !== socket.id) {
      // The old socket has not timed out yet; this reconnect supersedes it.
      const old = io.sockets.sockets.get(slot.id);
      if (old) {
        old.data.roomCode = null;
        old.data.role = null;
        old.leave(code);
      }
    }
    clearTimeout(slot.timer);
    slot.timer = null;
    slot.id = socket.id;
    attach(socket, code, role);
    notifyCounterpart(room, role, 'peer-resumed');
    reply(ack, { ok: true, peer: Boolean(room[otherRole(role)]?.id) });
  });

  socket.on('signal', (payload) => {
    const { roomCode, role } = socket.data;
    const room = rooms.get(roomCode);
    if (!room || !role || !payload || typeof payload !== 'object') return;
    const target = room[otherRole(role)]?.id;
    if (target) io.to(target).emit('signal', payload);
  });

  socket.on('host:input', (event) => {
    if (socket.data.role !== 'host' || !socket.data.local) return;
    inputBridge?.send(event);
  });

  socket.on('host:bridge:start', async (ack) => {
    if (socket.data.role !== 'host') {
      return reply(ack, { ok: false, reason: 'not-host', error: 'Start a host session first.' });
    }
    if (!builtinBridgeEnabled) {
      return reply(ack, {
        ok: false,
        reason: 'unsupported',
        error: bridgeSupported()
          ? 'The built-in input bridge is turned off (BUILTIN_INPUT_BRIDGE=0); the Windows input agent is needed.'
          : 'This server runs in Docker (or not on Windows), so it cannot control Windows; the Windows input agent is needed.',
      });
    }
    if (!socket.data.local) {
      return reply(ack, { ok: false, reason: 'remote-page', error: 'This page is not open on the PC that runs the server.' });
    }
    reply(ack, await startInputBridge());
  });

  socket.on('host:monitors', async (ack) => {
    if (socket.data.role !== 'host' || !socket.data.local || !inputBridge) return reply(ack, { ok: false, list: [] });
    reply(ack, { ok: true, list: await inputBridge.refreshMonitors() });
  });

  socket.on('host:nudge', async (ack) => {
    if (socket.data.role !== 'host' || !socket.data.local || !inputBridge) {
      return reply(ack, { ok: false, message: 'The built-in input bridge is not running.' });
    }
    reply(ack, await inputBridge.nudge());
  });

  socket.on('leave', () => detach(socket, { grace: false }));
  socket.on('disconnect', () => detach(socket, { grace: true }));
});

// Over Tailscale, browsers need a STUN responder on the PC's Tailscale address.
// It must run natively on Windows; under Docker the input agent provides it.
const stunResponder = bridgeSupported() && process.env.STUN_RESPONDER !== '0'
  ? new StunResponder({ log: console }).start()
  : null;

server.listen(PORT, '0.0.0.0', async () => {
  console.log(`LAN Screen Controller is ready on ${scheme}://localhost:${PORT}`);
  for (const url of lanUrls()) console.log(`Phone address (same Wi-Fi): ${url}`);
  const remoteUrl = await tailscaleUrl(PORT);
  if (remoteUrl) console.log(`Phone address (anywhere, Tailscale): ${remoteUrl}`);
  console.log('Open localhost on the PC and one phone address above on the phone.');
  if (process.env.PUBLIC_URL && !process.env.PUBLIC_URL.startsWith(`${scheme}://`)) {
    console.warn(`Warning: PUBLIC_URL does not start with ${scheme}:// but the server is running ${usingHttps ? 'with' : 'without'} HTTPS.`);
  }
  if (!usingHttps && !remoteUrl) console.log('Tip: use HTTPS (or Tailscale, see README) for Bluetooth controller access on phones.');
});

function shutdown() {
  inputBridge?.stop();
  stunResponder?.stop();
  io.close();
  setTimeout(() => process.exit(), 1500).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
