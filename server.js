const path = require('path');
const http = require('http');
const https = require('https');
const fs = require('fs');
const crypto = require('crypto');
const os = require('os');
const { spawn } = require('child_process');
const express = require('express');
const { Server } = require('socket.io');

const PORT = Number(process.env.PORT || 3000);
const app = express();
const keyPath = process.env.HTTPS_KEY;
const certPath = process.env.HTTPS_CERT;
if ((keyPath && !certPath) || (!keyPath && certPath)) {
  throw new Error('Set both HTTPS_KEY and HTTPS_CERT, or neither one.');
}
const usingHttps = Boolean(keyPath && certPath);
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
      if (address.family === 'IPv4' && !address.internal) urls.push(`${usingHttps ? 'https' : 'http'}://${address.address}:${PORT}`);
    }
  }
  return urls;
}

app.get('/api/network', (_req, res) => res.json({ urls: lanUrls() }));

/**
 * Rooms are deliberately kept only in memory: a pairing code expires as soon
 * as both tabs disconnect or this local server is stopped.
 */
const rooms = new Map();
let inputBridge = null;

function startInputBridge() {
  if (process.platform !== 'win32') {
    return { ok: false, error: 'The bundled input bridge is for Windows.' };
  }
  if (inputBridge && !inputBridge.killed) return { ok: true, alreadyRunning: true };

  const script = path.join(__dirname, 'host', 'input-bridge.ps1');
  inputBridge = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  inputBridge.stdout.on('data', (data) => console.log(`[input bridge] ${data}`));
  inputBridge.stderr.on('data', (data) => console.warn(`[input bridge] ${data}`));
  inputBridge.on('error', (error) => console.error('Unable to start input bridge:', error.message));
  inputBridge.on('exit', (code) => {
    console.log(`Input bridge stopped (${code ?? 'unknown'}).`);
    inputBridge = null;
  });
  return { ok: true, alreadyRunning: false };
}

function forwardInput(event) {
  if (!inputBridge || inputBridge.killed || !inputBridge.stdin.writable) return false;
  try {
    inputBridge.stdin.write(`${JSON.stringify(event)}\n`);
    return true;
  } catch {
    return false;
  }
}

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

function clearRoomFor(socket) {
  const code = socket.data.roomCode;
  const role = socket.data.role;
  if (!code || !role) return;
  const room = rooms.get(code);
  if (!room) return;

  if (room[role] === socket.id) room[role] = null;
  socket.leave(code);

  const counterpart = role === 'host' ? room.remote : room.host;
  if (counterpart) io.to(counterpart).emit('peer-left');
  if (!room.host && !room.remote) rooms.delete(code);
  socket.data.roomCode = null;
  socket.data.role = null;
}

io.on('connection', (socket) => {
  socket.on('host:create', (ack) => {
    clearRoomFor(socket);
    const code = uniqueCode();
    rooms.set(code, { host: socket.id, remote: null });
    socket.data.roomCode = code;
    socket.data.role = 'host';
    socket.join(code);
    ack?.({ ok: true, code });
  });

  socket.on('remote:join', (rawCode, ack) => {
    clearRoomFor(socket);
    const code = normaliseCode(rawCode);
    const room = rooms.get(code);
    if (!room || !room.host) return ack?.({ ok: false, error: 'That PC pairing code is not available.' });
    if (room.remote) return ack?.({ ok: false, error: 'A phone is already connected to that PC.' });

    room.remote = socket.id;
    socket.data.roomCode = code;
    socket.data.role = 'remote';
    socket.join(code);
    io.to(room.host).emit('remote-ready');
    ack?.({ ok: true });
  });

  socket.on('signal', (payload) => {
    const { roomCode, role } = socket.data;
    const room = rooms.get(roomCode);
    if (!room || !role || !payload || typeof payload !== 'object') return;
    const target = role === 'host' ? room.remote : room.host;
    if (target) io.to(target).emit('signal', payload);
  });

  // Only the browser tab that owns the host role can forward input to the
  // local Windows bridge. Remote phones can never call this Socket.IO event.
  socket.on('host:input', (event) => {
    if (socket.data.role !== 'host' || !event || typeof event !== 'object') return;
    forwardInput(event);
  });

  socket.on('host:bridge:start', (ack) => {
    if (socket.data.role !== 'host') return ack?.({ ok: false, error: 'Only the PC host may start the input bridge.' });
    ack?.(startInputBridge());
  });

  socket.on('leave', () => clearRoomFor(socket));
  socket.on('disconnect', () => clearRoomFor(socket));
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`LAN Screen Controller is ready on ${usingHttps ? 'https' : 'http'}://localhost:${PORT}`);
  for (const url of lanUrls()) console.log(`Phone address: ${url}`);
  console.log('Open localhost on the PC and one phone address above on the phone.');
  if (!usingHttps) console.log('Tip: configure HTTPS_KEY and HTTPS_CERT for reliable Bluetooth controller access on phones.');
});
