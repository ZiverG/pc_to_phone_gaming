/**
 * Shared wrapper around host/input-bridge.ps1, used by both server.js (the
 * built-in bridge for native Windows runs) and host/input-agent.js (the
 * loopback agent used with Docker).
 *
 * The bridge speaks newline-delimited JSON. Commands go in on stdin; it prints:
 *   {"t":"monitors",...}  at startup (= ready) and when asked to re-enumerate
 *   {"t":"problem",...}   injection problems (rejected input, admin windows)
 *   {"t":"nudge",...}     result of the cursor self-test
 *
 * Set INPUT_BRIDGE_DRY_RUN=1 to start it with -DryRun: it then prints what it
 * would inject instead of injecting anything (used by the end-to-end test).
 */
const path = require('path');
const { spawn } = require('child_process');
const { EventEmitter } = require('events');

const SCRIPT = path.join(__dirname, 'input-bridge.ps1');
const START_TIMEOUT_MS = 20_000;
const AXES = ['lx', 'ly', 'rx', 'ry', 'lt', 'rt'];
const PAD_BUTTONS = ['a', 'b', 'x', 'y', 'lb', 'rb', 'menu', 'view', 'up', 'down', 'left', 'right'];

function bridgeSupported() {
  return process.platform === 'win32';
}

function dryRunRequested() {
  return process.env.INPUT_BRIDGE_DRY_RUN === '1';
}

function clampNumber(value, min, max) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.min(max, Math.max(min, value));
}

/**
 * Whitelists and normalises one input event. Returns a clean copy, or null
 * when the event is not something the bridge should act on.
 */
function sanitizeInput(event) {
  if (!event || typeof event !== 'object' || Array.isArray(event)) return null;
  switch (event.t) {
    case 'key':
      if (typeof event.code !== 'string' || !/^[A-Za-z0-9]{1,24}$/.test(event.code)) return null;
      if (event.action !== 'down' && event.action !== 'up') return null;
      return { t: 'key', code: event.code, action: event.action };
    case 'text': {
      if (typeof event.text !== 'string') return null;
      // Keep newlines and tabs (sent as Enter/Tab), drop other control characters.
      const text = event.text.replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, '').slice(0, 256);
      return text ? { t: 'text', text } : null;
    }
    case 'pointer': {
      const x = clampNumber(event.x, 0, 1);
      const y = clampNumber(event.y, 0, 1);
      return x === null || y === null ? null : { t: 'pointer', x, y };
    }
    case 'mouse':
      if (event.button !== 'left' && event.button !== 'right') return null;
      if (event.action !== 'down' && event.action !== 'up') return null;
      return { t: 'mouse', button: event.button, action: event.action };
    case 'wheel': {
      const delta = clampNumber(event.delta, -1200, 1200);
      return delta === null || delta === 0 ? null : { t: 'wheel', delta: Math.round(delta) };
    }
    case 'gamepad': {
      const clean = { t: 'gamepad', arrows: event.arrows === true, buttons: {} };
      for (const axis of AXES) clean[axis] = clampNumber(event[axis], -1, 1) ?? 0;
      const buttons = event.buttons && typeof event.buttons === 'object' ? event.buttons : {};
      for (const name of PAD_BUTTONS) clean.buttons[name] = buttons[name] === true;
      return clean;
    }
    case 'target':
      return Number.isInteger(event.monitor) && event.monitor >= 0 && event.monitor < 64
        ? { t: 'target', monitor: event.monitor }
        : null;
    case 'monitors':
    case 'reset':
    case 'nudge':
      return { t: event.t };
    default:
      return null;
  }
}

class InputBridge extends EventEmitter {
  constructor({ log = console, args = [] } = {}) {
    super();
    this.log = log;
    this.alive = true;
    this.started = false;
    this.monitors = [];
    this.dryRun = dryRunRequested();
    this.ready = new Promise((resolve, reject) => {
      this.once('monitors', () => resolve());
      this.once('stopped', reject);
    });
    // Callers that never await `ready` must not trigger an unhandled rejection.
    this.ready.catch(() => {});

    const scriptArgs = [...(this.dryRun ? ['-DryRun'] : []), ...args];
    this.child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT, ...scriptArgs], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.startTimer = setTimeout(() => {
      if (this.started) return;
      this.fail(new Error('The Windows input bridge did not start in time.'));
      this.child.kill();
    }, START_TIMEOUT_MS);

    let buffered = '';
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (chunk) => {
      buffered += chunk;
      let newline;
      while ((newline = buffered.indexOf('\n')) >= 0) {
        const line = buffered.slice(0, newline).trim();
        buffered = buffered.slice(newline + 1);
        if (line) this.handleLine(line);
      }
    });
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (data) => this.log.warn(`[input bridge] ${data.trimEnd()}`));
    this.child.stdin.on('error', () => {}); // EPIPE after the bridge exits is reported via 'exit'.
    this.child.on('error', (error) => this.fail(new Error(`Unable to start the Windows input bridge: ${error.message}`)));
    this.child.on('exit', (code) => this.fail(new Error(`Windows input bridge stopped (${code ?? 'unknown'}).`)));
  }

  handleLine(line) {
    let message = null;
    if (line.startsWith('{')) {
      try {
        message = JSON.parse(line);
      } catch {
        message = null;
      }
    }
    if (message?.t === 'monitors' && Array.isArray(message.list)) {
      this.monitors = message.list;
      if (message.dryRun === true) this.dryRun = true;
      if (!this.started) {
        this.started = true;
        clearTimeout(this.startTimer);
      }
      this.emit('monitors', this.monitors);
      return;
    }
    if (message?.t === 'problem' && typeof message.message === 'string') {
      const problem = { level: message.level === 'error' ? 'error' : 'warning', message: message.message };
      this.log.warn(`[input bridge] ${problem.level}: ${problem.message}`);
      this.emit('problem', problem);
      return;
    }
    if (message?.t === 'nudge') {
      this.emit('nudge', { ok: message.ok === true, message: String(message.message || ''), dryRun: this.dryRun });
      return;
    }
    this.log.log(`[input bridge] ${line}`);
  }

  fail(error) {
    if (!this.alive) return;
    this.alive = false;
    clearTimeout(this.startTimer);
    this.log.error(error.message);
    this.emit('stopped', error);
  }

  isReady() {
    return this.alive && this.started && this.child.stdin.writable;
  }

  send(event) {
    const clean = sanitizeInput(event);
    if (!clean || !this.alive || !this.child.stdin.writable) return false;
    this.child.stdin.write(`${JSON.stringify(clean)}\n`);
    return true;
  }

  reset() {
    return this.send({ t: 'reset' });
  }

  /** Sends one command and resolves with the next `event` it produces (or `fallback` on timeout). */
  async request(command, event, fallback, timeoutMs) {
    try {
      await this.ready;
    } catch {
      return fallback;
    }
    return new Promise((resolve) => {
      const done = (value) => {
        clearTimeout(timer);
        this.off(event, done);
        resolve(value ?? fallback);
      };
      const timer = setTimeout(() => done(fallback), timeoutMs);
      this.on(event, done);
      if (!this.send(command)) done(fallback);
    });
  }

  /** Asks the bridge to re-enumerate displays; resolves with the latest list. */
  async refreshMonitors(timeoutMs = 3000) {
    const list = await this.request({ t: 'monitors' }, 'monitors', null, timeoutMs);
    return list || this.monitors;
  }

  /** Cursor self-test: moves the cursor 5px and back, reports whether Windows accepted it. */
  nudge(timeoutMs = 5000) {
    return this.request({ t: 'nudge' }, 'nudge', { ok: false, message: 'The Windows input bridge did not answer.', dryRun: this.dryRun }, timeoutMs);
  }

  /** Closes stdin; the bridge releases every held key/button, then exits. */
  stop() {
    if (this.child.stdin.writable) this.child.stdin.end();
  }
}

module.exports = { InputBridge, bridgeSupported, sanitizeInput };
