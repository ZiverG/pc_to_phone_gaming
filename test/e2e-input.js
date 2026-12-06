/**
 * End-to-end test: phone input → PC host page → Windows input bridge.
 *
 * Runs the real server and the real Windows input agent with the bridge in
 * dry-run mode (INPUT_BRIDGE_DRY_RUN=1: it logs instead of injecting), and
 * drives two headless Chromium browsers over the DevTools protocol: one is the
 * PC host page, the other emulates a phone (touch, mobile viewport, plain-HTTP
 * LAN address). Nothing is ever injected into this desktop: the test checks the
 * dry-run flag before sending any input and refuses to run next to a real agent.
 *
 * Usage: npm run test:e2e   (Windows, Chrome or Edge installed; CHROME_PATH overrides)
 */
const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { tailscaleIPv4 } = require('../host/tailscale');

const ROOT = path.join(__dirname, '..');
const DOCKER_LIKE_PORT = 3999; // built-in bridge disabled: the agent is required (as under Docker)
const NATIVE_PORT = 3998; // native server with the built-in bridge
const OTHER_NETWORK_PORT = 3997; // phone on "another network": STUN-derived addresses only
const AGENT_HEALTH = 'http://127.0.0.1:3210/health';
const PROFILE_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'lan-controller-e2e-'));
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const children = new Set();
const logs = { server: [], agent: [] };
let failures = 0;

function findBrowser() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Google/Chrome/Application/chrome.exe'),
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  ].filter(Boolean);
  const found = candidates.find((candidate) => fs.existsSync(candidate));
  if (!found) throw new Error('Chrome or Edge not found; set CHROME_PATH.');
  return found;
}

function lanIp() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const address of list || []) {
      const usable = address.family === 'IPv4' && !address.internal && !address.address.startsWith('169.254.') && !address.address.startsWith('100.');
      if (usable) return address.address;
    }
  }
  throw new Error('No LAN IPv4 address found (the phone page needs one).');
}

function check(name, ok, detail) {
  const shown = detail === undefined ? '' : ` -> ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${shown}`);
  if (!ok) failures += 1;
  return ok;
}

function spawnTracked(command, args, options, logName) {
  const child = spawn(command, args, options);
  children.add(child);
  child.on('exit', () => children.delete(child));
  if (logName) {
    const push = (data) => String(data).split(/\r?\n/).filter(Boolean).forEach((line) => logs[logName].push(line));
    child.stdout.on('data', push);
    child.stderr.on('data', push);
  }
  return child;
}

function kill(child) {
  if (!child || child.exitCode !== null) return;
  try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
}

function startServer(port, extraEnv = {}) {
  return spawnTracked(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), PUBLIC_URL: '', INPUT_BRIDGE_DRY_RUN: '1', ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  }, 'server');
}

function startAgent(appPort) {
  return spawnTracked(process.execPath, ['host/input-agent.js'], {
    cwd: ROOT,
    env: { ...process.env, APP_PORT: String(appPort), INPUT_BRIDGE_DRY_RUN: '1', INPUT_AGENT_ORIGINS: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  }, 'agent');
}

async function waitFor(predicate, what, timeout = 15000) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try { last = await predicate(); if (last) return last; } catch (error) { last = error.message; }
    await wait(150);
  }
  throw new Error(`timed out waiting for ${what} (last: ${JSON.stringify(last)})`);
}

async function httpStatus(url) {
  try { return (await fetch(url)).status; } catch { return 0; }
}

async function agentHealth() {
  try { return await (await fetch(AGENT_HEALTH)).json(); } catch { return null; }
}

/** Waits until the agent's bridge has finished starting (it answers 503 until then). */
function agentReady(what) {
  return waitFor(async () => { const health = await agentHealth(); return health?.ok ? health : null; }, what, 30000);
}

// --- Minimal DevTools-protocol client --------------------------------------------

async function openBrowser(name, debugPort, { hideLocalIps = false } = {}) {
  spawnTracked(findBrowser(), [
    '--headless=new', `--remote-debugging-port=${debugPort}`, `--user-data-dir=${path.join(PROFILE_ROOT, name)}`,
    '--no-first-run', '--no-default-browser-check', '--remote-allow-origins=*',
    // Chrome hides local addresses behind ".local" names by default; phases A/B turn that off for speed.
    ...(hideLocalIps ? [] : ['--disable-features=WebRtcHideLocalIpsWithMdns']),
    '--autoplay-policy=no-user-gesture-required', '--window-size=1280,800', 'about:blank',
  ], { stdio: 'ignore' });
  const target = await waitFor(async () => (await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json()).find((t) => t.type === 'page'), `${name} browser`);
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  let nextId = 0;
  const pending = new Map();
  ws.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    if (message.id !== undefined) {
      const entry = pending.get(message.id);
      pending.delete(message.id);
      if (entry) message.error ? entry.reject(new Error(message.error.message)) : entry.resolve(message.result);
    } else if (message.method === 'Runtime.exceptionThrown') {
      const details = message.params.exceptionDetails;
      console.log(`    [${name} page exception] ${details.exception?.description || details.text}`);
    }
  };
  const page = {
    send: (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++nextId;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    }),
    async eval(expression) {
      const result = await page.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
      return result.result.value;
    },
    text: (selector) => page.eval(`document.querySelector(${JSON.stringify(selector)})?.textContent ?? ''`),
    until: (expression, what, timeout) => waitFor(() => page.eval(expression), `${name}: ${what}`, timeout),
    async center(selector) {
      return page.eval(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height }; })()`);
    },
    touch: (type, points) => page.send('Input.dispatchTouchEvent', { type, touchPoints: points }),
    async tap(x, y, hold = 60) {
      await page.touch('touchStart', [{ x, y, id: 1 }]);
      await wait(hold);
      await page.touch('touchEnd', []);
    },
    async drag(from, to, steps = 8) {
      await page.touch('touchStart', [{ x: from.x, y: from.y, id: 1 }]);
      for (let i = 1; i <= steps; i += 1) {
        await wait(20);
        await page.touch('touchMove', [{ x: from.x + ((to.x - from.x) * i) / steps, y: from.y + ((to.y - from.y) * i) / steps, id: 1 }]);
      }
      await wait(60);
      await page.touch('touchEnd', []);
    },
    async tapSelector(selector, hold) {
      const point = await page.center(selector);
      await page.tap(point.x, point.y, hold);
    },
  };
  await page.send('Page.enable');
  await page.send('Runtime.enable');
  return page;
}

const SCREEN_STUB = `
  navigator.mediaDevices.getDisplayMedia = async () => {
    const canvas = document.createElement('canvas'); canvas.width = 1920; canvas.height = 1080;
    const g = canvas.getContext('2d'); let n = 0;
    setInterval(() => { g.fillStyle = 'hsl(' + ((n++ * 9) % 360) + ' 60% 40%)'; g.fillRect(0, 0, 1920, 1080); }, 40);
    const stream = canvas.captureStream(30);
    const track = stream.getVideoTracks()[0];
    const original = track.getSettings.bind(track);
    track.getSettings = () => ({ ...original(), displaySurface: 'monitor', width: 1920, height: 1080 });
    return stream;
  };`;

// Simulates the phone being on another network (e.g. mobile data + Tailscale):
// host candidates (the LAN path) are dropped on both sides, so only addresses
// learned from the STUN responder are left. Also records connections for getStats.
const OTHER_NETWORK = `(() => {
  const keep = (text) => !/ typ host( |$)/.test(text || '');
  const originalAdd = RTCPeerConnection.prototype.addIceCandidate;
  RTCPeerConnection.prototype.addIceCandidate = function (candidate, ...rest) {
    if (candidate && candidate.candidate && !keep(candidate.candidate)) return Promise.resolve();
    return originalAdd.call(this, candidate, ...rest);
  };
  const originalSet = RTCPeerConnection.prototype.setRemoteDescription;
  RTCPeerConnection.prototype.setRemoteDescription = function (description, ...rest) {
    if (description && description.sdp) {
      const sdp = description.sdp.split('\\r\\n').filter((line) => !line.startsWith('a=candidate:') || keep(line)).join('\\r\\n');
      description = { type: description.type, sdp };
    }
    return originalSet.call(this, description, ...rest);
  };
  const Original = window.RTCPeerConnection;
  window.__connections = [];
  window.RTCPeerConnection = function (...args) { const pc = new Original(...args); window.__connections.push(pc); return pc; };
  window.RTCPeerConnection.prototype = Original.prototype;
})();`;

const SELECTED_PAIR = `(async () => {
  const pc = window.__connections[window.__connections.length - 1];
  if (!pc || pc.connectionState !== 'connected') return null;
  const stats = await pc.getStats();
  const byId = new Map();
  stats.forEach((report) => byId.set(report.id, report));
  let pair = null;
  stats.forEach((report) => { if (report.type === 'transport' && report.selectedCandidatePairId) pair = byId.get(report.selectedCandidatePairId); });
  if (!pair) return null;
  const local = byId.get(pair.localCandidateId) || {};
  const remote = byId.get(pair.remoteCandidateId) || {};
  return { local: local.candidateType, remote: remote.candidateType, address: remote.address || remote.ip || '' };
})()`;

async function startHostSession(host, url) {
  await host.send('Page.navigate', { url });
  await host.until(`document.readyState === 'complete' && typeof io === 'function'`, 'host page load');
  await host.eval(`document.querySelector('#hostChoice').click()`);
  return host.until(`(t => /^[A-Z0-9]{6}$/.test(t) && t)(document.querySelector('#pairingCode').textContent)`, 'pairing code');
}

async function joinFromPhone(phone, url, code) {
  await phone.send('Page.navigate', { url });
  await phone.until(`document.readyState === 'complete' && typeof io === 'function'`, 'phone page load');
  await phone.eval(`document.querySelector('#remoteChoice').click()`);
  await phone.eval(`document.querySelector('#codeInput').value = ${JSON.stringify(code)}; document.querySelector('#joinForm').requestSubmit()`);
  await phone.until(`document.querySelector('#controlsChip').textContent === 'Controls: connected'`, 'controls link', 20000);
  await phone.until(`document.querySelector('#remoteVideo').videoWidth > 0`, 'phone video');
}

/** Runs `action` and returns the dry-run lines the bridge logged meanwhile. */
async function bridgeLines(logName, action, settle = 600) {
  const start = logs[logName].length;
  await action();
  await wait(settle);
  return logs[logName].slice(start).filter((line) => line.includes('DRY ')).map((line) => line.replace(/^.*DRY /, ''));
}

const windowsState = (host) => host.eval(`document.querySelector('#windowsInput').dataset.state`);

async function main() {
  const lan = lanIp();
  if (await agentHealth()) {
    throw new Error('A Windows input agent is already running on port 3210. Close it before running this test (it could inject real input).');
  }

  const host = await openBrowser('host', 9333);
  const phone = await openBrowser('phone', 9334);
  await host.send('Page.addScriptToEvaluateOnNewDocument', { source: SCREEN_STUB });
  await phone.send('Emulation.setDeviceMetricsOverride', { width: 412, height: 915, deviceScaleFactor: 2, mobile: true });
  await phone.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });

  // === Phase A: Docker-like (no built-in bridge), agent started late ===========
  console.log('--- Phase A: server without built-in bridge (like Docker) + Windows input agent');
  startServer(DOCKER_LIKE_PORT, { BUILTIN_INPUT_BRIDGE: '0' });
  await waitFor(async () => (await httpStatus(`http://127.0.0.1:${DOCKER_LIKE_PORT}/api/network`)) === 200, 'server A');
  const codeA = await startHostSession(host, `http://localhost:${DOCKER_LIKE_PORT}/`);
  check('host session started', true, codeA);
  await host.until(`document.querySelector('#windowsInput').dataset.state === 'off'`, 'Windows input OFF without agent');
  const offDetail = await host.text('#windowsInputDetail');
  check('no agent: host shows OFF with "npm run agent" advice', /npm run agent/.test(offDetail), offDetail);

  await joinFromPhone(phone, `http://${lan}:${DOCKER_LIKE_PORT}/`, codeA);
  check('phone paired, controls link open, video playing', true);
  await phone.until(`document.querySelector('#pcInputChip').textContent === 'PC input: OFF'`, 'phone shows PC input OFF');
  check('phone shows "PC input: OFF" with a reason', (await phone.text('#pcInputReason')).includes('npm run agent'), await phone.text('#pcInputReason'));

  const pad = await phone.center('#trackpad');
  await phone.tap(pad.x, pad.y);
  await host.until(`!document.querySelector('#inputWarning').classList.contains('hidden')`, 'host warning banner');
  check('input while OFF: host counts it and shows the warning', /received · 0 sent/.test(await host.text('#hostInputCounts')), await host.text('#hostInputCounts'));

  let agent = startAgent(DOCKER_LIKE_PORT);
  const health = await agentReady('agent health');
  if (!check('agent bridge runs in dry-run mode (safety gate)', health.ok && health.dryRun === true, health)) throw new Error('refusing to continue without dry-run');
  const started = Date.now();
  await host.until(`document.querySelector('#windowsInput').dataset.state === 'on'`, 'auto-connect to agent', 10000);
  check('agent started later: host connects by itself, no click', true, `${Date.now() - started} ms`);
  await host.until(`/input agent \\(dry run\\)/.test(document.querySelector('#windowsInputLabel').textContent)`, 'dry-run label');
  check('host label', true, await host.text('#windowsInputLabel'));
  await phone.until(`document.querySelector('#pcInputChip').textContent === 'PC input: ON (dry run)'`, 'phone shows PC input ON');
  check('phone shows "PC input: ON"', true);
  check('warning banner cleared', await host.eval(`document.querySelector('#inputWarning').classList.contains('hidden')`));

  let lines = await bridgeLines('agent', () => phone.tap(pad.x, pad.y));
  check('tap -> move + left click', lines.some((l) => l.startsWith('move')) && lines.includes('mouse left down') && lines.includes('mouse left up'), lines);
  lines = await bridgeLines('agent', () => phone.drag({ x: pad.x - pad.w * 0.3, y: pad.y }, { x: pad.x + pad.w * 0.3, y: pad.y }));
  check('drag -> cursor moves', lines.filter((l) => l.startsWith('move')).length >= 2, `${lines.length} lines`);
  lines = await bridgeLines('agent', async () => {
    await phone.touch('touchStart', [{ x: pad.x, y: pad.y, id: 1 }]);
    await wait(40);
    await phone.touch('touchStart', [{ x: pad.x, y: pad.y, id: 1 }, { x: pad.x + 40, y: pad.y, id: 2 }]);
    await wait(80);
    await phone.touch('touchEnd', []);
  });
  check('two-finger tap -> right click', lines.includes('mouse right down') && lines.includes('mouse right up'), lines);
  lines = await bridgeLines('agent', () => phone.tapSelector('.mouse-buttons button[data-mouse="left"]', 150));
  check('LEFT CLICK button', lines.includes('mouse left down') && lines.includes('mouse left up'), lines);
  lines = await bridgeLines('agent', () => phone.tapSelector('[data-wheel="-120"]'));
  check('scroll down', lines.includes('wheel -120'), lines);
  await phone.eval(`document.querySelector('#keyboardInput').focus()`);
  lines = await bridgeLines('agent', () => phone.send('Input.insertText', { text: 'Hi!' }));
  check('typing "Hi!"', lines.some((l) => l.startsWith('text 3')), lines);
  lines = await bridgeLines('agent', async () => {
    const key = { key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8 };
    await phone.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...key });
    await phone.send('Input.dispatchKeyEvent', { type: 'keyUp', ...key });
  });
  check('Backspace', lines.some((l) => l.includes('vk=0x08') && l.endsWith('down')), lines);
  await phone.tapSelector('.mode-tab[data-mode="controller"]');
  await wait(200);
  lines = await bridgeLines('agent', () => phone.tapSelector('[data-gp-button="a"]', 150));
  check('controller A -> Space', lines.includes('key vk=0x20 scan=0x39 down') && lines.includes('key vk=0x20 scan=0x39 up'), lines);
  const stick = await phone.center('#leftStick');
  lines = await bridgeLines('agent', () => phone.drag(stick, { x: stick.x + stick.w * 0.45, y: stick.y }));
  check('stick right -> D', lines.some((l) => l.startsWith('key vk=0x44') && l.endsWith('down')) && lines.some((l) => l.startsWith('key vk=0x44') && l.endsWith('up')), lines);
  lines = await bridgeLines('agent', () => phone.tapSelector('[data-gp-axis="lt"]', 150));
  check('LT -> left mouse button', lines.includes('mouse left down') && lines.includes('mouse left up'), lines);
  await phone.tapSelector('.mode-tab[data-mode="touch"]');

  lines = await bridgeLines('agent', () => host.eval(`document.querySelector('#testWindowsInput').click()`), 1200);
  check('"Test Windows input" reaches the bridge', lines.includes('nudge') && /Dry run/.test(await host.text('#toast')), await host.text('#toast'));
  const counts = await host.text('#hostInputCounts');
  const [received, forwarded] = (counts.match(/\d+/g) || []).map(Number);
  check('host counters: everything after ON was sent to Windows', received > 0 && forwarded > 0 && forwarded < received, counts);

  kill(agent);
  await host.until(`document.querySelector('#windowsInput').dataset.state === 'off'`, 'OFF after agent stops', 8000);
  check('agent stopped: host shows OFF', /agent stopped/.test(await host.text('#windowsInputDetail')), await host.text('#windowsInputDetail'));
  await phone.until(`document.querySelector('#pcInputChip').textContent === 'PC input: OFF'`, 'phone OFF after agent stops');
  check('agent stopped: phone shows OFF', true);

  agent = startAgent(DOCKER_LIKE_PORT);
  const health2 = await agentReady('agent health (restart)');
  if (!check('restarted agent is in dry-run mode (safety gate)', health2.dryRun === true, health2)) throw new Error('refusing to continue without dry-run');
  await host.until(`document.querySelector('#windowsInput').dataset.state === 'on'`, 'reconnect after agent restart', 10000);
  check('agent restarted: host reconnects by itself', true);
  lines = await bridgeLines('agent', () => phone.tap(pad.x, pad.y));
  check('tap after reconnect', lines.includes('mouse left down'), lines);
  kill(agent);
  await waitFor(async () => !(await agentHealth()), 'agent gone');

  // === Phase B: native server, built-in bridge ===================================
  console.log('--- Phase B: native server with built-in bridge (no agent)');
  startServer(NATIVE_PORT);
  await waitFor(async () => (await httpStatus(`http://127.0.0.1:${NATIVE_PORT}/api/network`)) === 200, 'server B');
  const codeB = await startHostSession(host, `http://localhost:${NATIVE_PORT}/`);
  await host.until(`document.querySelector('#windowsInput').dataset.state === 'on'`, 'built-in bridge auto-start', 30000);
  const labelB = await host.text('#windowsInputLabel');
  if (!check('built-in bridge started automatically, in dry-run mode (safety gate)', /built-in bridge \(dry run\)/.test(labelB), labelB)) throw new Error('refusing to continue without dry-run');
  await joinFromPhone(phone, `http://${lan}:${NATIVE_PORT}/`, codeB);
  await phone.until(`document.querySelector('#pcInputChip').textContent === 'PC input: ON (dry run)'`, 'phone ON (built-in)');
  const padB = await phone.center('#trackpad');
  lines = await bridgeLines('server', () => phone.tap(padB.x, padB.y));
  check('tap via built-in bridge', lines.includes('mouse left down') && lines.includes('mouse left up'), lines);
  lines = await bridgeLines('server', () => host.eval(`document.querySelector('#testWindowsInput').click()`), 1200);
  check('"Test Windows input" via built-in bridge', lines.includes('nudge'), lines);

  // === Phase C: phone on another network (what Tailscale needs) ================
  console.log('--- Phase C: phone on another network (no LAN path; STUN-derived addresses only)');
  const stunIp = tailscaleIPv4() || lan;
  startServer(OTHER_NETWORK_PORT, { TAILSCALE_IP: stunIp });
  await waitFor(async () => (await httpStatus(`http://127.0.0.1:${OTHER_NETWORK_PORT}/api/network`)) === 200, 'server C');
  const rtc = await (await fetch(`http://127.0.0.1:${OTHER_NETWORK_PORT}/api/rtc-config`)).json();
  check('rtc-config offers the STUN responder', rtc.iceServers?.[0]?.urls === `stun:${stunIp}:3478`, rtc);
  const host2 = await openBrowser('host-remote', 9335, { hideLocalIps: true });
  const phone2 = await openBrowser('phone-remote', 9336, { hideLocalIps: true });
  await host2.send('Page.addScriptToEvaluateOnNewDocument', { source: SCREEN_STUB + OTHER_NETWORK });
  await phone2.send('Page.addScriptToEvaluateOnNewDocument', { source: OTHER_NETWORK });
  await phone2.send('Emulation.setDeviceMetricsOverride', { width: 412, height: 915, deviceScaleFactor: 2, mobile: true });
  await phone2.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  const codeC = await startHostSession(host2, `http://localhost:${OTHER_NETWORK_PORT}/`);
  await host2.until(`document.querySelector('#windowsInput').dataset.state === 'on'`, 'built-in bridge (C)', 30000);
  if (!check('phase C bridge is in dry-run mode (safety gate)', /\(dry run\)/.test(await host2.text('#windowsInputLabel')))) throw new Error('refusing to continue without dry-run');
  await joinFromPhone(phone2, `http://${lan}:${OTHER_NETWORK_PORT}/`, codeC);
  const pair = await host2.until(SELECTED_PAIR, 'selected candidate pair');
  // The local side of a pair is always this browser's own socket ("host"); the
  // remote side proves the phone was reached through a STUN-derived address.
  check('connected without the LAN path, over STUN-derived addresses', ['srflx', 'prflx'].includes(pair.remote), pair);
  await phone2.until(`/^Link: /.test(document.querySelector('#pathChip').textContent) && !/not connected/.test(document.querySelector('#pathChip').textContent)`, 'link chip');
  check('phone shows the link path', true, await phone2.text('#pathChip'));
  const padC = await phone2.center('#trackpad');
  lines = await bridgeLines('server', () => phone2.tap(padC.x, padC.y));
  check('tap over the STUN-derived link reaches the bridge', lines.includes('mouse left down') && lines.includes('mouse left up'), lines);
  const mode = await host2.eval(`(() => { document.querySelector('[data-video-mode="detail"]').click(); return window.__connections.at(-1).getSenders().find((s) => s.track && s.track.kind === 'video').track.contentHint; })()`);
  check('Sharp switch sets contentHint=detail', mode === 'detail', mode);
}

main()
  .catch((error) => {
    console.log(`ERROR ${error.message}`);
    failures += 1;
  })
  .finally(() => {
    for (const child of [...children]) kill(child);
    try { fs.rmSync(PROFILE_ROOT, { recursive: true, force: true }); } catch {}
    if (failures) {
      console.log('--- server log'); logs.server.filter((l) => !l.includes('DRY ')).forEach((l) => console.log(`  ${l}`));
      console.log('--- agent log'); logs.agent.filter((l) => !l.includes('DRY ')).forEach((l) => console.log(`  ${l}`));
    }
    console.log(failures ? `${failures} FAILED` : 'ALL PASSED');
    process.exit(failures ? 1 : 0);
  });
