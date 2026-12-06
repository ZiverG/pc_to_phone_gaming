/**
 * Minimal STUN responder (RFC 5389 Binding only) for use over Tailscale.
 *
 * Browsers hide their own addresses behind random ".local" names, which can't
 * be resolved across Tailscale, so a phone off the home Wi-Fi could never
 * reach the PC's browser. Asking this responder (on the PC's Tailscale
 * address) lets each browser learn the address it is seen from on the tailnet
 * (a "srflx" candidate), and WebRTC then connects directly over Tailscale.
 *
 * It must run natively on Windows (input agent or native server): inside a
 * Docker container it would only see Docker's gateway address.
 */
const dgram = require('dgram');
const { tailscaleIPv4 } = require('./tailscale');

const STUN_PORT = 3478;
const MAGIC_COOKIE = 0x2112a442;
const BINDING_REQUEST = 0x0001;
const BINDING_SUCCESS = 0x0101;
const XOR_MAPPED_ADDRESS = 0x0020;
const RECHECK_MS = 10_000;

/** Builds the Binding Success Response for `request` sent from `rinfo`, or null to ignore it. */
function bindingResponse(request, rinfo) {
  if (!Buffer.isBuffer(request) || request.length < 20) return null;
  const length = request.readUInt16BE(2);
  if (request.readUInt16BE(0) !== BINDING_REQUEST || request.readUInt32BE(4) !== MAGIC_COOKIE) return null;
  if (length % 4 !== 0 || length + 20 !== request.length) return null;
  const octets = String(rinfo.address).split('.').map(Number);
  if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;

  const response = Buffer.alloc(32);
  response.writeUInt16BE(BINDING_SUCCESS, 0);
  response.writeUInt16BE(12, 2); // one attribute: 4-byte header + 8-byte value
  response.writeUInt32BE(MAGIC_COOKIE, 4);
  request.copy(response, 8, 8, 20); // transaction ID
  response.writeUInt16BE(XOR_MAPPED_ADDRESS, 20);
  response.writeUInt16BE(8, 22);
  response.writeUInt8(0x01, 25); // IPv4 (byte 24 is reserved = 0)
  response.writeUInt16BE((rinfo.port ^ (MAGIC_COOKIE >>> 16)) & 0xffff, 26);
  const address = octets.reduce((value, octet) => ((value << 8) | octet) >>> 0, 0);
  response.writeUInt32BE((address ^ MAGIC_COOKIE) >>> 0, 28);
  return response;
}

/**
 * Keeps a STUN responder bound to `address()` (default: this PC's Tailscale
 * IPv4), re-checking every 10 s so signing in to Tailscale later just works.
 */
class StunResponder {
  constructor({ log = console, port = STUN_PORT, address = tailscaleIPv4 } = {}) {
    this.log = log;
    this.port = port;
    this.addressFn = address;
    this.socket = null;
    this.address = null; // address the socket is bound to
    this.busy = false;
    this.timer = null;
    this.lastProblem = '';
  }

  start() {
    this.check();
    this.timer = setInterval(() => this.check(), RECHECK_MS);
    this.timer.unref();
    return this;
  }

  check() {
    if (this.busy) return;
    const wanted = this.addressFn() || null;
    if (this.socket && wanted === this.address) return; // already serving the right address
    if (this.socket) {
      this.socket.close();
      this.socket = null;
      this.address = null;
    }
    if (!wanted) return;

    this.busy = true;
    const socket = dgram.createSocket('udp4');
    socket.on('message', (message, rinfo) => {
      const response = bindingResponse(message, rinfo);
      if (response) socket.send(response, rinfo.port, rinfo.address);
    });
    socket.once('error', (error) => {
      this.busy = false;
      socket.close();
      // EADDRINUSE: the native server and the agent both run, and the other one
      // already answers; this one retries quietly in case that process exits.
      const problem = `${wanted}:${error.code || error.message}`;
      if (error.code !== 'EADDRINUSE' && problem !== this.lastProblem) {
        this.log.warn(`STUN responder could not use ${wanted}:${this.port} (${error.code || error.message}).`);
      }
      this.lastProblem = problem;
    });
    socket.bind(this.port, wanted, () => {
      this.busy = false;
      this.lastProblem = '';
      this.socket = socket;
      this.address = wanted;
      this.port = socket.address().port;
      this.log.log(`STUN responder for Tailscale listening on ${wanted}:${this.port}.`);
    });
  }

  stop() {
    clearInterval(this.timer);
    this.socket?.close();
    this.socket = null;
  }
}

module.exports = { StunResponder, bindingResponse, STUN_PORT };
