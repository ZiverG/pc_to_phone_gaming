// Fast checks without a browser: STUN responder, Tailscale config endpoints, and
// that phones relayed by `tailscale serve` never count as "this PC".
// Run with `npm test`.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const dgram = require('dgram');
const net = require('net');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { bindingResponse, StunResponder } = require('../host/stun-server');

const ROOT = path.join(__dirname, '..');
const MAGIC_COOKIE = 0x2112a442;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function bindingRequest() {
  const request = Buffer.alloc(20);
  request.writeUInt16BE(0x0001, 0);
  request.writeUInt16BE(0, 2);
  request.writeUInt32BE(MAGIC_COOKIE, 4);
  crypto.randomBytes(12).copy(request, 8);
  return request;
}

function decodeXorMappedAddress(response) {
  assert.equal(response.readUInt16BE(0), 0x0101, 'Binding Success Response');
  assert.equal(response.readUInt32BE(4), MAGIC_COOKIE);
  assert.equal(response.readUInt16BE(20), 0x0020, 'XOR-MAPPED-ADDRESS');
  const port = response.readUInt16BE(26) ^ (MAGIC_COOKIE >>> 16);
  const value = (response.readUInt32BE(28) ^ MAGIC_COOKIE) >>> 0;
  return { address: [24, 16, 8, 0].map((shift) => (value >>> shift) & 0xff).join('.'), port };
}

test('STUN: answers a Binding Request with the sender\'s address', () => {
  const request = bindingRequest();
  const response = bindingResponse(request, { address: '100.101.102.103', port: 54321 });
  assert.ok(response);
  assert.deepEqual(response.subarray(8, 20), request.subarray(8, 20), 'transaction ID is echoed');
  assert.deepEqual(decodeXorMappedAddress(response), { address: '100.101.102.103', port: 54321 });
});

test('STUN: ignores anything that is not a valid Binding Request', () => {
  const rinfo = { address: '100.101.102.103', port: 1 };
  assert.equal(bindingResponse(Buffer.from('hello'), rinfo), null);
  const wrongCookie = bindingRequest();
  wrongCookie.writeUInt32BE(0xdeadbeef, 4);
  assert.equal(bindingResponse(wrongCookie, rinfo), null);
  const wrongType = bindingRequest();
  wrongType.writeUInt16BE(0x0111, 0);
  assert.equal(bindingResponse(wrongType, rinfo), null);
  const wrongLength = Buffer.concat([bindingRequest(), Buffer.alloc(3)]);
  assert.equal(bindingResponse(wrongLength, rinfo), null);
});

test('STUN: the responder answers over UDP', async () => {
  const silent = { log() {}, warn() {} };
  const responder = new StunResponder({ address: () => '127.0.0.1', port: 0, log: silent }).start();
  try {
    for (let i = 0; i < 40 && !responder.socket; i += 1) await wait(25);
    assert.ok(responder.socket, 'responder bound');
    const client = dgram.createSocket('udp4');
    await new Promise((resolve) => client.bind(0, '127.0.0.1', resolve));
    const reply = new Promise((resolve) => client.once('message', resolve));
    client.send(bindingRequest(), responder.port, '127.0.0.1');
    const mapped = decodeXorMappedAddress(await reply);
    assert.deepEqual(mapped, { address: '127.0.0.1', port: client.address().port });
    client.close();
  } finally {
    responder.stop();
  }
});

test('Tailscale: finds the published app in `serve status --json` and detects tailnet IPs', () => {
  const { serveUrlFromConfig, isTailscaleIPv4 } = require('../host/tailscale');
  const site = (proxy) => ({ Handlers: { '/': { Proxy: proxy } } });
  assert.equal(serveUrlFromConfig({}, 3000), null, 'logged out / nothing served');
  assert.equal(serveUrlFromConfig({ TCP: { 443: { HTTPS: true } }, Web: { 'desktop-abc.tail1234.ts.net:443': site('http://127.0.0.1:3000') } }, 3000), 'https://desktop-abc.tail1234.ts.net');
  assert.equal(serveUrlFromConfig({ Web: { 'desktop-abc.tail1234.ts.net:443': site('http://127.0.0.1:8080') } }, 3000), null, 'another app');
  assert.equal(serveUrlFromConfig({ Web: { 'desktop-abc.tail1234.ts.net:8443': site('http://127.0.0.1:3000') } }, 3000), null, 'not on 443');
  assert.equal(serveUrlFromConfig({ Web: { 'desktop-abc.tail1234.ts.net:443': site('http://localhost:30001') } }, 3000), null, 'port prefix only');
  assert.ok(isTailscaleIPv4('100.64.0.1') && isTailscaleIPv4('100.127.255.254'));
  assert.ok(!isTailscaleIPv4('100.63.0.1') && !isTailscaleIPv4('100.128.0.1') && !isTailscaleIPv4('192.168.1.5'));
});

// --- Server -------------------------------------------------------------------------

async function freePort() {
  const probe = net.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

/** Minimal Socket.IO v4 client over Node's WebSocket (with custom headers). */
function connectSocket(port, headers) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/socket.io/?EIO=4&transport=websocket`, { headers });
    const acks = new Map();
    let nextAck = 1;
    ws.onerror = () => reject(new Error('websocket error'));
    ws.onmessage = ({ data }) => {
      if (data.startsWith('0')) ws.send('40');
      else if (data === '2') ws.send('3');
      else if (data.startsWith('40')) {
        resolve({
          call: (event, ...args) => new Promise((done) => {
            const id = nextAck++;
            acks.set(id, done);
            ws.send(`42${id}${JSON.stringify([event, ...args])}`);
          }),
          close: () => ws.close(),
        });
      } else if (data.startsWith('43')) {
        const [, id, body] = data.match(/^43(\d+)(.*)$/);
        acks.get(Number(id))?.(JSON.parse(body)[0]);
        acks.delete(Number(id));
      }
    };
  });
}

test('server: Tailscale endpoints and proxied phones', async (t) => {
  const port = await freePort();
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      PUBLIC_URL: '',
      TAILSCALE_IP: '100.100.100.100',
      TAILSCALE_URL: 'https://pc.example.ts.net',
      STUN_RESPONDER: '0',
      INPUT_BRIDGE_DRY_RUN: '1',
      BUILTIN_INPUT_BRIDGE: '1',
    },
    stdio: 'ignore',
  });
  t.after(() => {
    try {
      if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
      else child.kill();
    } catch {}
  });
  for (let i = 0; i < 80; i += 1) {
    try { if ((await fetch(`http://127.0.0.1:${port}/api/network`)).ok) break; } catch {}
    await wait(100);
  }

  const rtc = await (await fetch(`http://127.0.0.1:${port}/api/rtc-config`)).json();
  assert.deepEqual(rtc, { iceServers: [{ urls: 'stun:100.100.100.100:3478' }] });
  const network = await (await fetch(`http://127.0.0.1:${port}/api/network`)).json();
  assert.equal(network.tailscale, 'https://pc.example.ts.net');

  // A phone relayed by `tailscale serve` connects from 127.0.0.1 with proxy headers.
  const proxied = await connectSocket(port, { 'X-Forwarded-For': '100.101.102.103', 'Tailscale-User-Login': 'someone@example.com' });
  assert.equal((await proxied.call('host:create')).ok, true);
  const refused = await proxied.call('host:bridge:start');
  assert.equal(refused.ok, false, 'a proxied page must not drive Windows input');
  assert.equal(refused.reason, process.platform === 'win32' ? 'remote-page' : 'unsupported');
  proxied.close();

  if (process.platform === 'win32') {
    const local = await connectSocket(port, {});
    assert.equal((await local.call('host:create')).ok, true);
    const allowed = await local.call('host:bridge:start');
    assert.equal(allowed.ok, true, 'the PC\'s own page may use the built-in bridge');
    assert.equal(allowed.dryRun, true);
    local.close();
  }
});
