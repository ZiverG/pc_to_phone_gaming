/* global io */
(() => {
  const $ = (selector) => document.querySelector(selector);
  const $$ = (selector) => [...document.querySelectorAll(selector)];
  const AGENT_URL = 'http://127.0.0.1:3210';
  const WINDOWS_RETRY_MS = 3000;
  const AXES = ['lx', 'ly', 'rx', 'ry', 'lt', 'rt'];
  const PHONE_INPUT_TYPES = new Set(['key', 'text', 'pointer', 'mouse', 'wheel', 'gamepad']);
  const VIDEO_MODE_KEY = 'lancast-video-mode';
  const DEGRADATION = { motion: 'maintain-framerate', detail: 'maintain-resolution' };

  const socket = io();
  const state = {
    role: null,
    code: null,
    token: null,
    pc: null,
    channel: null,
    stream: null,
    pendingCandidates: [],
    restartTimer: 0,
    // Host
    remotePresent: false,
    monitors: [],
    monitorIndex: 0,
    monitorChosenByUser: false,
    counters: { received: 0, forwarded: 0, ignoredWhileOff: 0 },
    windows: {
      on: false,          // phone input is being passed to Windows
      via: null,          // 'agent' | 'built-in'
      reason: '',         // why it is off, and what to do
      problem: '',        // latest problem reported by the bridge
      dryRun: false,
      connecting: false,
      serverRefused: false,
      lastRefusal: null,  // the server's last answer to host:bridge:start
      agent: null,
      retryTimer: 0,
      problemTimer: 0,
    },
    videoMode: readVideoMode(), // 'motion' (Smooth) or 'detail' (Sharp)
    pathTimer: 0,
    // Remote
    virtualPad: emptyPad(),
    physicalPad: emptyPad(),
    lastPadSent: '',
    gamepadLoop: 0,
  };

  function emptyPad() {
    return {
      lx: 0, ly: 0, rx: 0, ry: 0, lt: 0, rt: 0,
      buttons: { a: false, b: false, x: false, y: false, lb: false, rb: false, menu: false, view: false, up: false, down: false, left: false, right: false },
    };
  }
  function setPill(text, mode = 'idle') { const el = $('#connectionPill'); el.dataset.state = mode; el.querySelector('span').textContent = text; }
  function toast(message) { const el = $('#toast'); el.textContent = message; el.classList.add('show'); clearTimeout(toast.timer); toast.timer = setTimeout(() => el.classList.remove('show'), 3200); }
  function switchScreen(id) { $$('.screen, #landing').forEach((el) => el.classList.add('hidden')); $(id).classList.remove('hidden'); }
  function signal(payload) { socket.emit('signal', payload); }
  function peerHealthy() { return state.pc?.connectionState === 'connected' && state.channel?.readyState === 'open'; }
  function clearSession() { state.code = null; state.token = null; }
  function pageIsLocalhost() { return ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname); }
  function readVideoMode() { try { return localStorage.getItem(VIDEO_MODE_KEY) === 'detail' ? 'detail' : 'motion'; } catch { return 'motion'; } }

  // --- WebRTC -----------------------------------------------------------------

  /** Only STUN servers are accepted (they reveal addresses, never relay data). */
  function sanitizeIceServers(list) {
    if (!Array.isArray(list)) return [];
    return list
      .filter((server) => server && [].concat(server.urls).every((url) => typeof url === 'string' && /^stuns?:/i.test(url)))
      .map((server) => ({ urls: server.urls }))
      .slice(0, 4);
  }

  /**
   * Over Tailscale the server returns a STUN server on the PC's Tailscale
   * address, so both browsers learn tailnet addresses they can connect on.
   * The host passes the same list to the phone inside its offer.
   */
  async function loadIceServers() {
    try {
      const response = await fetch('/api/rtc-config', { cache: 'no-store' });
      return sanitizeIceServers((await response.json()).iceServers);
    } catch {
      return [];
    }
  }

  function makePeer(iceServers = []) {
    closePeer();
    const pc = new RTCPeerConnection({ iceServers });
    state.pc = pc;
    pc.onicecandidate = ({ candidate }) => { if (candidate && state.pc === pc) signal({ type: 'candidate', candidate }); };
    pc.onconnectionstatechange = () => { if (state.pc === pc) handleConnectionState(pc.connectionState); };
    pc.ontrack = ({ streams }) => {
      if (state.role !== 'remote') return;
      $('#remoteVideo').srcObject = streams[0];
      $('#remoteEmpty').classList.add('hidden');
      $('#remoteVideo').play().catch(() => {});
    };
    pc.ondatachannel = (event) => attachChannel(event.channel);
    return pc;
  }

  function closePeer() {
    clearTimeout(state.restartTimer);
    clearInterval(state.pathTimer);
    state.pathTimer = 0;
    renderLinkPath(null);
    const hadChannel = Boolean(state.channel);
    if (state.channel) { try { state.channel.close(); } catch {} }
    if (state.pc) { try { state.pc.close(); } catch {} }
    state.channel = null; state.pc = null; state.pendingCandidates = [];
    if (hadChannel && state.role === 'host') releaseAll();
    if (state.role === 'remote') { renderControlsChip(); renderPcStatus(null); }
  }

  function handleConnectionState(current) {
    if (current === 'connected') {
      setPill('Direct link', 'live');
      if (state.role === 'host') {
        $('#hostPeerStatus').textContent = 'Phone connected — direct WebRTC link live';
        applyVideoMode();
      }
      if (state.role === 'remote') $('#remoteStatus').textContent = 'Connected to PC';
      refreshLinkPath();
      clearInterval(state.pathTimer);
      state.pathTimer = setInterval(refreshLinkPath, 5000);
      return;
    }
    if (current === 'disconnected') {
      setPill('Reconnecting…', 'working');
      if (state.role === 'host') { releaseAll(); $('#hostPeerStatus').textContent = 'Phone link interrupted — reconnecting…'; }
      if (state.role === 'remote') $('#remoteStatus').textContent = 'Link interrupted — reconnecting…';
      return;
    }
    if (current === 'failed') {
      setPill('Connection lost', 'idle');
      if (state.role === 'host') {
        releaseAll();
        $('#hostPeerStatus').textContent = 'Phone link lost — retrying…';
        scheduleHostRestart();
      }
      if (state.role === 'remote') $('#remoteStatus').textContent = 'Connection lost — waiting for the PC to reconnect…';
    }
  }

  function isTailnetAddress(address = '') {
    const parts = String(address).split('.').map(Number);
    if (parts.length === 4) return parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127;
    return /^fd7a:115c:a1e0:/i.test(String(address));
  }

  /** Which path the selected ICE candidate pair uses: Local network, Tailscale, … */
  async function linkPath(pc) {
    const stats = await pc.getStats();
    const byId = new Map();
    stats.forEach((report) => byId.set(report.id, report));
    let pair = null;
    stats.forEach((report) => { if (report.type === 'transport' && report.selectedCandidatePairId) pair = byId.get(report.selectedCandidatePairId) || pair; });
    if (!pair) stats.forEach((report) => { if (!pair && report.type === 'candidate-pair' && report.state === 'succeeded' && report.nominated) pair = report; });
    if (!pair) return null;
    const local = byId.get(pair.localCandidateId) || {};
    const remote = byId.get(pair.remoteCandidateId) || {};
    if ([local.address || local.ip, remote.address || remote.ip].some(isTailnetAddress)) return 'Tailscale';
    if (local.candidateType === 'relay' || remote.candidateType === 'relay') return 'relay server';
    return 'Local network';
  }

  async function refreshLinkPath() {
    const pc = state.pc;
    if (!pc || pc.connectionState !== 'connected') return;
    let path = null;
    try { path = await linkPath(pc); } catch {}
    if (state.pc === pc) renderLinkPath(path);
  }

  function renderLinkPath(path) {
    const chip = $('#pathChip');
    chip.dataset.state = path ? 'on' : 'unknown';
    chip.textContent = path ? `Link: ${path}` : 'Link: not connected';
    $('#hostLinkPath').textContent = path ? `Link: ${path}` : '';
  }

  /** Host only: rebuild the peer connection if the phone is still paired. */
  function scheduleHostRestart() {
    clearTimeout(state.restartTimer);
    state.restartTimer = setTimeout(() => {
      if (state.role === 'host' && state.remotePresent && !peerHealthy()) startHostOffer().catch(reportError);
    }, 1000);
  }

  async function addOrQueueCandidate(candidate) {
    if (!candidate) return;
    if (!state.pc || !state.pc.remoteDescription) { state.pendingCandidates.push(candidate); return; }
    try { await state.pc.addIceCandidate(candidate); } catch (error) { console.warn('Ignored ICE candidate', error); }
  }

  async function drainCandidates() {
    const candidates = state.pendingCandidates.splice(0);
    for (const candidate of candidates) {
      try { await state.pc.addIceCandidate(candidate); } catch (error) { console.warn('Ignored ICE candidate', error); }
    }
  }

  function attachChannel(channel) {
    state.channel = channel;
    channel.onopen = () => {
      if (state.role === 'remote') {
        renderControlsChip();
        // Re-send the current controller state so anything still held is applied.
        state.lastPadSent = '';
        sendPad({ notify: false });
      }
      if (state.role === 'host') {
        $('#hostPeerStatus').textContent = 'Phone connected — controls ready';
        sendPcStatus();
      }
    };
    channel.onclose = () => {
      if (state.channel !== channel) return;
      if (state.role === 'host') releaseAll();
      if (state.role === 'remote') { renderControlsChip(); renderPcStatus(null); }
    };
    if (state.role === 'host') {
      channel.onmessage = (event) => {
        let input;
        try { input = JSON.parse(event.data); } catch { return; }
        // The phone may only send input; target/reset/monitors stay host-controlled.
        if (!input || !PHONE_INPUT_TYPES.has(input.t)) return;
        state.counters.received += 1;
        if (forwardHostInput(input)) state.counters.forwarded += 1;
        else if (!state.windows.on) state.counters.ignoredWhileOff += 1;
        $('#hostInputStatus').textContent = describeInput(input);
        renderCounters();
      };
    }
    if (state.role === 'remote') {
      channel.onmessage = (event) => {
        let message;
        try { message = JSON.parse(event.data); } catch { return; }
        if (message?.t === 'pc-status') renderPcStatus(message);
      };
    }
  }

  function describeInput(input) {
    if (input.t === 'gamepad') return `Controller input: ${Object.keys(input.buttons || {}).filter((key) => input.buttons[key]).join(', ') || 'sticks moving'}`;
    if (input.t === 'key') return `Keyboard: ${input.code} ${input.action}`;
    if (input.t === 'text') return `Typed ${String(input.text).length} character(s)`;
    if (input.t === 'mouse') return `Mouse ${input.button} ${input.action}`;
    if (input.t === 'wheel') return `Scroll ${input.delta > 0 ? 'up' : 'down'}`;
    return 'Pointer input received';
  }

  function reportError(error) { console.error(error); toast(error.message || String(error)); }

  async function acceptSignal(payload) {
    if (!payload) return;
    try {
      if (payload.type === 'candidate') {
        await addOrQueueCandidate(payload.candidate);
      } else if (payload.type === 'offer' && state.role === 'remote') {
        // Synchronous on purpose: candidates that follow the offer must find this connection.
        const pc = makePeer(sanitizeIceServers(payload.iceServers));
        await pc.setRemoteDescription(payload.sdp);
        await drainCandidates();
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        if (state.pc === pc) signal({ type: 'answer', sdp: pc.localDescription });
      } else if (payload.type === 'answer' && state.role === 'host' && state.pc?.signalingState === 'have-local-offer') {
        await state.pc.setRemoteDescription(payload.sdp);
        await drainCandidates();
      }
    } catch (error) { console.error(error); toast(`Connection issue: ${error.message}`); }
  }

  let lastNotConnectedToast = 0;

  /** Phone → PC. Returns false (and tells the user, at most every 3 s) when the controls link is down. */
  function sendInput(payload, { notify = true } = {}) {
    if (state.channel?.readyState === 'open') {
      state.channel.send(JSON.stringify(payload));
      return true;
    }
    if (notify && state.role === 'remote' && !document.hidden && performance.now() - lastNotConnectedToast > 3000) {
      lastNotConnectedToast = performance.now();
      toast('Controls aren’t connected to the PC yet — waiting for the direct link.');
    }
    return false;
  }

  // --- Host: capture and pairing --------------------------------------------

  async function createHostSession(replace = false) {
    if (!navigator.mediaDevices?.getDisplayMedia) throw new Error('This browser does not support screen capture. Use Chrome, Edge or Opera on the PC.');
    setPill('Selecting screen', 'working');
    const nextStream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: 60, max: 60 }, cursor: 'always', displaySurface: 'monitor' },
      audio: false,
      preferCurrentTab: false,
      selfBrowserSurface: 'exclude',
    });
    const previous = state.stream;
    state.stream = nextStream;
    $('#hostPreview').srcObject = nextStream;
    $('#hostEmpty').classList.add('hidden');
    $('#hostCaptureStatus').textContent = 'Ready to share';
    const track = nextStream.getVideoTracks()[0];
    track.addEventListener('ended', () => { if (state.stream === nextStream) stopHostSession(); }, { once: true });
    state.monitorChosenByUser = false;
    updateSurfaceWarning();
    autoSelectMonitor();
    applyVideoMode();

    if (!replace) {
      createRoom();
    } else {
      // Swap the track in place when possible; this avoids renegotiating.
      const sender = state.pc?.getSenders().find((s) => s.track?.kind === 'video');
      if (sender) {
        await sender.replaceTrack(track);
        toast('Screen source changed.');
      } else if (state.remotePresent) {
        toast('Screen source changed. Reconnecting the phone…');
        startHostOffer().catch(reportError);
      }
    }
    if (previous) previous.getTracks().forEach((t) => t.stop());
  }

  function createRoom() {
    socket.emit('host:create', (result) => {
      if (!result?.ok) return toast('Could not create pairing session.');
      state.code = result.code;
      state.token = result.token;
      state.remotePresent = false;
      state.counters = { received: 0, forwarded: 0, ignoredWhileOff: 0 };
      renderCounters();
      $('#pairingCode').textContent = result.code;
      $('#hostPeerStatus').textContent = 'Waiting for a phone to enter the code';
      setPill('Waiting for phone', 'working');
      ensureWindowsInput();
    });
  }

  async function startHostOffer() {
    if (!state.stream || state.role !== 'host') return;
    const iceServers = await loadIceServers();
    if (!state.stream || state.role !== 'host') return;
    const pc = makePeer(iceServers);
    state.stream.getTracks().forEach((track) => pc.addTrack(track, state.stream));
    // Reliable + ordered: a lost or reordered key-up/mouse-up would leave input stuck.
    attachChannel(pc.createDataChannel('controls'));
    applyVideoMode();
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    if (state.pc === pc) signal({ type: 'offer', sdp: pc.localDescription, iceServers });
  }

  // --- Host: video quality when bandwidth is short ------------------------------

  /** Smooth ('motion') keeps the frame rate for games; Sharp ('detail') keeps resolution for text. */
  function applyVideoMode() {
    const mode = state.videoMode;
    const track = state.stream?.getVideoTracks()[0];
    if (track && 'contentHint' in track) track.contentHint = mode;
    const sender = state.pc?.getSenders().find((s) => s.track?.kind === 'video');
    if (sender) {
      try {
        const parameters = sender.getParameters();
        parameters.degradationPreference = DEGRADATION[mode];
        sender.setParameters(parameters).catch(() => {});
      } catch {
        // Older browsers: contentHint alone already steers the encoder.
      }
    }
    $$('[data-video-mode]').forEach((button) => {
      const active = button.dataset.videoMode === mode;
      button.classList.toggle('active', active);
      button.setAttribute('aria-pressed', String(active));
    });
  }

  function setVideoMode(mode) {
    state.videoMode = mode === 'detail' ? 'detail' : 'motion';
    try { localStorage.setItem(VIDEO_MODE_KEY, state.videoMode); } catch {}
    applyVideoMode();
    toast(state.videoMode === 'motion' ? 'Smooth: keeps the frame rate when bandwidth is short.' : 'Sharp: keeps full resolution when bandwidth is short.');
  }

  function stopHostSession() {
    closePeer();
    releaseAll();
    if (state.stream) { state.stream.getTracks().forEach((track) => track.stop()); state.stream = null; }
    socket.emit('leave');
    clearSession();
    state.remotePresent = false;
    state.role = null;
    clearTimeout(state.windows.retryTimer);
    $('#hostPreview').srcObject = null; $('#hostEmpty').classList.remove('hidden');
    $('#pairingCode').textContent = '••••••'; $('#hostCaptureStatus').textContent = 'Session ended';
    $('#surfaceWarning').classList.add('hidden');
    renderWindowsInput();
    setPill('Ready'); switchScreen('#landing');
  }

  // --- Host: Windows input ------------------------------------------------------
  //
  // Phone input reaches Windows through either the Windows input agent
  // (`npm run agent`, required with Docker) or the server's built-in bridge
  // (native runs on Windows). The host page connects automatically when the
  // session starts and keeps retrying while neither is available.

  function renderWindowsInput() {
    const w = state.windows;
    const pending = !w.on && !w.reason;
    $('#windowsInput').dataset.state = w.on ? 'on' : pending ? 'pending' : 'off';
    $('#windowsInputLabel').textContent = w.on
      ? `Windows input: ON · ${w.via === 'agent' ? 'input agent' : 'built-in bridge'}${w.dryRun ? ' (dry run)' : ''}`
      : pending ? 'Windows input: connecting…' : 'Windows input: OFF';
    $('#windowsInputDetail').textContent = w.on
      ? (w.dryRun ? 'Dry run: phone input is logged by the bridge, not injected.' : 'Phone input is passed to Windows.')
      : (w.reason || 'Looking for the Windows input agent…');
    $('#windowsInputProblem').textContent = w.problem;
    $('#windowsInputProblem').classList.toggle('hidden', !w.problem);
    $('#retryWindowsInput').classList.toggle('hidden', w.on || state.role !== 'host');
    $('#testWindowsInput').classList.toggle('hidden', !w.on);
    if (!w.on) $('#monitorField').classList.add('hidden');
    renderCounters();
  }

  function renderCounters() {
    const { received, forwarded, ignoredWhileOff } = state.counters;
    $('#hostInputCounts').textContent = `Phone events: ${received} received · ${forwarded} sent to Windows`;
    const warn = state.role === 'host' && !state.windows.on && ignoredWhileOff > 0;
    $('#inputWarning').textContent = warn
      ? 'Phone input is arriving, but Windows input is OFF, so the PC ignores it. See “Windows input” for what to do.'
      : '';
    $('#inputWarning').classList.toggle('hidden', !warn);
  }

  /** Tells the phone whether its input is reaching Windows (and why not). */
  function sendPcStatus() {
    if (state.role !== 'host' || state.channel?.readyState !== 'open') return;
    const w = state.windows;
    state.channel.send(JSON.stringify({
      t: 'pc-status',
      input: w.on ? 'on' : 'off',
      via: w.via,
      dryRun: w.dryRun,
      reason: w.on ? w.problem : (w.reason || 'The PC is still connecting to Windows input.'),
    }));
  }

  function setWindowsInput(on, { via = null, reason = '', dryRun = false } = {}) {
    const w = state.windows;
    w.on = on;
    w.via = on ? via : null;
    w.reason = on ? '' : reason;
    w.dryRun = on && dryRun;
    if (on) {
      state.counters.ignoredWhileOff = 0;
    } else {
      if (w.agent) { const agent = w.agent; w.agent = null; agent.close(); }
      scheduleWindowsRetry();
    }
    renderWindowsInput();
    sendPcStatus();
  }

  function scheduleWindowsRetry() {
    const w = state.windows;
    clearTimeout(w.retryTimer);
    if (state.role === 'host' && !w.on) w.retryTimer = setTimeout(ensureWindowsInput, WINDOWS_RETRY_MS);
  }

  function offReason(refusal) {
    const port = location.port ? `:${location.port}` : '';
    const notLocal = pageIsLocalhost() ? '' : ` If the agent is already running, open this page on the PC as http://localhost${port}.`;
    if (refusal?.reason === 'bridge-failed') {
      return `The built-in input bridge failed to start (${refusal.error}). Start the Windows input agent with "npm run agent" instead; this page connects to it automatically.`;
    }
    // e.g. "This server runs in Docker (or not on Windows), so it cannot control Windows; ..."
    const serverNote = refusal?.reason === 'unsupported' && refusal.error ? ` ${refusal.error}` : '';
    return `No Windows input agent is running on this PC.${serverNote} Start it with "npm run agent" in the project folder (the Docker launcher starts it automatically); this page connects to it by itself.${notLocal}`;
  }

  async function ensureWindowsInput() {
    const w = state.windows;
    clearTimeout(w.retryTimer);
    if (state.role !== 'host' || w.on || w.connecting) return;
    w.connecting = true;
    if (!w.reason) renderWindowsInput();
    let refusal = null;
    try {
      const agent = await connectAgent();
      if (agent) {
        if (state.role === 'host' && !w.on) useAgent(agent);
        else agent.close();
        return;
      }
      if (!w.serverRefused && socket.connected) {
        let result;
        try {
          result = await socket.timeout(30000).emitWithAck('host:bridge:start');
        } catch {
          result = { ok: false, reason: 'timeout', error: 'the server did not answer' };
        }
        if (result?.ok) {
          if (state.role === 'host' && !w.on) useServerBridge(result);
          return;
        }
        refusal = result;
        w.lastRefusal = result;
        // These answers will not change while this page stays open; keep trying the agent only.
        if (['unsupported', 'remote-page', 'bridge-failed'].includes(result?.reason)) w.serverRefused = true;
      }
    } finally {
      w.connecting = false;
    }
    if (state.role !== 'host' || w.on) return;
    const reason = !refusal && !w.serverRefused && !socket.connected
      ? 'Lost the connection to the server; reconnecting…'
      : offReason(refusal || w.lastRefusal);
    setWindowsInput(false, { reason });
  }

  function connectAgent() {
    return new Promise((resolve) => {
      let agent;
      try {
        agent = io(AGENT_URL, { transports: ['websocket'], reconnection: false, timeout: 1500, forceNew: true });
      } catch {
        resolve(null);
        return;
      }
      const finish = (result) => {
        clearTimeout(timer);
        agent.off('connect', onConnect);
        agent.off('connect_error', onError);
        if (!result) agent.close();
        resolve(result);
      };
      const onConnect = () => finish(agent);
      const onError = () => finish(null);
      const timer = setTimeout(onError, 1500);
      agent.on('connect', onConnect);
      agent.on('connect_error', onError);
    });
  }

  function useAgent(agent) {
    const w = state.windows;
    w.agent = agent;
    agent.on('disconnect', () => {
      if (w.agent !== agent) return;
      w.agent = null;
      setWindowsInput(false, { reason: 'The Windows input agent stopped (its window was closed or it crashed). Start it again with "npm run agent"; this page reconnects by itself.' });
    });
    agent.on('bridge-problem', showBridgeProblem);
    setWindowsInput(true, { via: 'agent' });
    agent.emit('monitors', (result) => {
      if (w.agent !== agent) return;
      if (result?.dryRun) { w.dryRun = true; renderWindowsInput(); sendPcStatus(); }
      setMonitors(result?.list);
    });
  }

  function useServerBridge(result) {
    setWindowsInput(true, { via: 'built-in', dryRun: Boolean(result.dryRun) });
    setMonitors(result.monitors);
  }

  function showBridgeProblem(problem) {
    if (!problem?.message) return;
    const w = state.windows;
    if (w.problem !== problem.message) toast(problem.message);
    w.problem = problem.message;
    clearTimeout(w.problemTimer);
    w.problemTimer = setTimeout(() => { w.problem = ''; renderWindowsInput(); sendPcStatus(); }, 30000);
    renderWindowsInput();
    sendPcStatus();
  }

  /** Releases every key and button the bridge is holding. */
  function releaseAll() { forwardHostInput({ t: 'reset' }); }

  /** Returns true when the event was handed to the agent or built-in bridge. */
  function forwardHostInput(input) {
    const w = state.windows;
    if (!w.on) return false;
    // Never queue input while disconnected: stale events replayed later are worse than lost ones.
    if (w.via === 'agent') {
      if (!w.agent?.connected) return false;
      w.agent.emit('input', input);
      return true;
    }
    if (w.via === 'built-in') {
      if (!socket.connected) return false;
      socket.emit('host:input', input);
      return true;
    }
    return false;
  }

  async function testWindowsInput() {
    const w = state.windows;
    const button = $('#testWindowsInput');
    button.disabled = true;
    button.textContent = 'Testing…';
    let result;
    try {
      if (w.via === 'agent' && w.agent?.connected) result = await w.agent.timeout(8000).emitWithAck('nudge');
      else if (w.via === 'built-in') result = await socket.timeout(8000).emitWithAck('host:nudge');
      else result = { ok: false, message: 'Windows input is not connected.' };
    } catch {
      result = { ok: false, message: 'The Windows input bridge did not answer.' };
    }
    button.disabled = false;
    button.textContent = 'Test Windows input';
    if (result?.ok) toast(result.message);
    else showBridgeProblem({ level: 'error', message: `Windows input test failed: ${result?.message || 'unknown error'}` });
  }

  // --- Host: monitor mapping --------------------------------------------------

  function setMonitors(list) {
    state.monitors = Array.isArray(list) ? list : [];
    const select = $('#monitorSelect');
    select.replaceChildren(...state.monitors.map((monitor, index) => {
      const label = `${monitor.primary ? 'Primary display' : `Display ${index + 1}`} — ${monitor.width}×${monitor.height}`;
      return new Option(label, String(index));
    }));
    $('#monitorField').classList.toggle('hidden', state.monitors.length < 2);
    autoSelectMonitor();
  }

  /** Picks the monitor whose resolution matches the shared screen, unless the user chose one. */
  function autoSelectMonitor() {
    if (!state.monitors.length) return;
    let index = state.monitorIndex < state.monitors.length ? state.monitorIndex : 0;
    if (!state.monitorChosenByUser) {
      const settings = state.stream?.getVideoTracks()[0]?.getSettings?.() || {};
      const matches = state.monitors
        .map((monitor, i) => ({ monitor, i }))
        .filter(({ monitor }) => monitor.width === settings.width && monitor.height === settings.height);
      index = matches.length === 1 ? matches[0].i : 0;
    }
    selectMonitor(index);
  }

  function selectMonitor(index) {
    state.monitorIndex = index;
    $('#monitorSelect').value = String(index);
    forwardHostInput({ t: 'target', monitor: index });
  }

  function updateSurfaceWarning() {
    const surface = state.stream?.getVideoTracks()[0]?.getSettings?.().displaySurface;
    const warn = Boolean(surface && surface !== 'monitor');
    $('#surfaceWarning').classList.toggle('hidden', !warn);
  }

  /** Shows the phone addresses: same Wi-Fi, and (when published) anywhere via Tailscale. */
  async function getLanAddress() {
    let info = null;
    try { info = await fetch('/api/network').then((response) => response.json()); } catch {}
    const sameNetwork = info?.urls?.[0] || (pageIsLocalhost() ? '' : `${location.protocol}//${location.host}`);
    $('#lanAddress').textContent = sameNetwork || 'Use the phone address shown in the terminal';
    const anywhere = info?.tailscale || '';
    $('#tailscaleAddress').textContent = anywhere;
    $('#tailscaleRow').classList.toggle('hidden', !anywhere);
  }

  async function copyText(selector, label) {
    try {
      await navigator.clipboard.writeText($(selector).textContent);
      toast(`${label} copied`);
    } catch {
      toast('Copy the address shown above');
    }
  }

  async function chooseHost() {
    state.role = 'host';
    switchScreen('#hostScreen'); getLanAddress();
    try { await createHostSession(); } catch (error) { toast(error.message); switchScreen('#landing'); state.role = null; setPill('Ready'); }
  }

  // --- Remote: pairing ----------------------------------------------------------

  function chooseRemote() {
    state.role = 'remote';
    switchScreen('#remoteScreen');
    showJoinCard('');
    renderControlsChip();
    renderPcStatus(null);
    startGamepadLoop();
    $('#codeInput').focus();
  }

  function showJoinCard(error) {
    $('#joinCard').classList.remove('hidden');
    $('#remoteConsole').classList.add('hidden');
    $('#joinError').textContent = error;
  }

  async function joinRemote(event) {
    event.preventDefault();
    const code = $('#codeInput').value.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (code.length !== 6) { $('#joinError').textContent = 'Enter all six characters.'; return; }
    $('#joinError').textContent = ''; setPill('Pairing', 'working');
    socket.emit('remote:join', code, (result) => {
      if (!result?.ok) { $('#joinError').textContent = result?.error || 'Unable to join this PC.'; setPill('Ready'); return; }
      state.code = code; state.token = result.token;
      $('#joinCard').classList.add('hidden'); $('#remoteConsole').classList.remove('hidden'); $('#remoteStatus').textContent = 'PC found — waiting for video…';
    });
  }

  function renderControlsChip() {
    const open = state.channel?.readyState === 'open';
    const chip = $('#controlsChip');
    chip.dataset.state = open ? 'on' : 'off';
    chip.textContent = open ? 'Controls: connected' : 'Controls: not connected';
  }

  /** Shows on the phone whether the PC is passing its input to Windows. */
  function renderPcStatus(status) {
    const chip = $('#pcInputChip');
    const reasonEl = $('#pcInputReason');
    if (!status) {
      chip.dataset.state = 'unknown';
      chip.textContent = 'PC input: waiting for PC';
      reasonEl.classList.add('hidden');
      return;
    }
    const on = status.input === 'on';
    chip.dataset.state = on ? 'on' : 'off';
    chip.textContent = on ? `PC input: ON${status.dryRun ? ' (dry run)' : ''}` : 'PC input: OFF';
    const reason = typeof status.reason === 'string' ? status.reason : '';
    reasonEl.textContent = reason;
    reasonEl.classList.toggle('hidden', !reason);
  }

  function releaseRemoteInput() {
    state.virtualPad = emptyPad();
    state.physicalPad = emptyPad();
    resetStickKnob();
    sendPad({ notify: false });
    sendInput({ t: 'mouse', button: 'left', action: 'up' }, { notify: false });
    sendInput({ t: 'mouse', button: 'right', action: 'up' }, { notify: false });
  }

  function disconnectRemote() {
    releaseRemoteInput();
    closePeer();
    socket.emit('leave');
    clearSession();
    state.role = null;
    $('#remoteVideo').srcObject = null; $('#remoteEmpty').classList.remove('hidden');
    setPill('Ready'); switchScreen('#landing');
  }

  // --- Remote: touchpad ---------------------------------------------------------

  let pendingPointer = null;
  let pointerFrame = 0;

  /**
   * Maps a touch to 0–1 coordinates on the visible video. The video uses
   * object-fit: contain, so letterbox bars are excluded.
   */
  function videoPoint(event) {
    const video = $('#remoteVideo');
    const box = video.getBoundingClientRect();
    let { left, top, width, height } = box;
    if (video.videoWidth && video.videoHeight) {
      const scale = Math.min(box.width / video.videoWidth, box.height / video.videoHeight);
      width = video.videoWidth * scale;
      height = video.videoHeight * scale;
      left += (box.width - width) / 2;
      top += (box.height - height) / 2;
    }
    const x = (event.clientX - left) / width;
    const y = (event.clientY - top) / height;
    return { x: Math.max(0, Math.min(1, x)), y: Math.max(0, Math.min(1, y)), inside: x >= 0 && x <= 1 && y >= 0 && y <= 1 };
  }

  function queuePointer(point) {
    pendingPointer = { x: Number(point.x.toFixed(4)), y: Number(point.y.toFixed(4)) };
    if (!pointerFrame) pointerFrame = requestAnimationFrame(flushPointer);
  }

  function flushPointer() {
    cancelAnimationFrame(pointerFrame);
    pointerFrame = 0;
    if (pendingPointer) { sendInput({ t: 'pointer', ...pendingPointer }); pendingPointer = null; }
  }

  function click(button) {
    flushPointer(); // the channel is ordered, so the cursor moves before the click
    sendInput({ t: 'mouse', button, action: 'down' });
    sendInput({ t: 'mouse', button, action: 'up' }, { notify: false });
  }

  function tapKey(code) {
    sendInput({ t: 'key', code, action: 'down' });
    sendInput({ t: 'key', code, action: 'up' }, { notify: false });
  }

  function initTouchpad() {
    const trackpad = $('#trackpad');
    const touches = new Map();
    let gesture = null;

    trackpad.addEventListener('pointerdown', (event) => {
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      const now = performance.now();
      if (!gesture) {
        const point = videoPoint(event);
        if (!point.inside) return; // touches on the letterbox bars do nothing
        gesture = { primary: event.pointerId, start: now, secondAt: null, maxTouches: 0, moved: false };
        queuePointer(point);
      } else if (gesture.secondAt === null) {
        gesture.secondAt = now;
      }
      touches.set(event.pointerId, { x: event.clientX, y: event.clientY });
      gesture.maxTouches = Math.max(gesture.maxTouches, touches.size);
      trackpad.setPointerCapture(event.pointerId);
    });

    trackpad.addEventListener('pointermove', (event) => {
      const touch = touches.get(event.pointerId);
      if (!touch || !gesture) return;
      if (Math.hypot(event.clientX - touch.x, event.clientY - touch.y) > 8) gesture.moved = true;
      if (event.pointerId === gesture.primary && gesture.maxTouches === 1) queuePointer(videoPoint(event));
    });

    const endTouch = (event, cancelled) => {
      if (!touches.delete(event.pointerId) || !gesture) return;
      if (cancelled) gesture.moved = true;
      if (touches.size > 0) return;
      const g = gesture;
      gesture = null;
      const duration = performance.now() - g.start;
      if (g.moved) return;
      if (g.maxTouches >= 2 && g.secondAt !== null && g.secondAt - g.start < 250 && duration < 450) click('right');
      else if (g.maxTouches === 1 && duration < 260) click('left');
    };
    trackpad.addEventListener('pointerup', (event) => endTouch(event, false));
    trackpad.addEventListener('pointercancel', (event) => endTouch(event, true));
    trackpad.addEventListener('contextmenu', (event) => event.preventDefault());

    $$('.mouse-buttons button').forEach((button) => bindHold(
      button,
      () => { flushPointer(); sendInput({ t: 'mouse', button: button.dataset.mouse, action: 'down' }); },
      () => sendInput({ t: 'mouse', button: button.dataset.mouse, action: 'up' }, { notify: false }),
    ));
    $$('[data-wheel]').forEach((button) => button.addEventListener('click', () => sendInput({ t: 'wheel', delta: Number(button.dataset.wheel) })));

    // Keyboard: printable text goes through `input` (handles capitals,
    // punctuation, autocorrect and IME composition); editing keys are sent as
    // key presses because mobile keyboards often report no usable key code.
    const keyboard = $('#keyboardInput');
    const editingKeys = new Set(['Enter', 'Backspace', 'Tab', 'Escape', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Delete', 'Home', 'End', 'PageUp', 'PageDown']);
    const flushText = () => {
      const text = keyboard.value;
      keyboard.value = '';
      if (text) sendInput({ t: 'text', text: text.slice(0, 256) });
    };
    keyboard.addEventListener('keydown', (event) => {
      if (event.isComposing || !editingKeys.has(event.key)) return;
      event.preventDefault();
      flushText();
      tapKey(event.key);
    });
    keyboard.addEventListener('beforeinput', (event) => {
      // While the IME is composing, deletes edit text that was never sent to the PC.
      if (event.isComposing || keyboard.value) return;
      if (event.inputType === 'deleteContentBackward') { event.preventDefault(); tapKey('Backspace'); }
      else if (event.inputType === 'insertLineBreak' || event.inputType === 'insertParagraph') { event.preventDefault(); flushText(); tapKey('Enter'); }
    });
    keyboard.addEventListener('input', (event) => { if (!event.isComposing) flushText(); });
    keyboard.addEventListener('compositionend', flushText);
  }

  // --- Remote: virtual and physical controller ------------------------------

  /** Merges on-screen and Bluetooth controllers so neither overrides the other. */
  function mergedPad() {
    const v = state.virtualPad;
    const p = state.physicalPad;
    const pad = { t: 'gamepad', arrows: $('#arrowMapping').checked, buttons: {} };
    for (const axis of AXES) pad[axis] = Math.abs(v[axis]) >= Math.abs(p[axis]) ? v[axis] : p[axis];
    for (const name of Object.keys(v.buttons)) pad.buttons[name] = v.buttons[name] || p.buttons[name];
    return pad;
  }

  function sendPad({ notify = true } = {}) {
    const pad = mergedPad();
    const encoded = JSON.stringify(pad);
    if (encoded === state.lastPadSent) return;
    state.lastPadSent = encoded;
    sendInput(pad, { notify });
  }

  function bindHold(element, onDown, onUp) {
    let held = false;
    element.addEventListener('pointerdown', (event) => {
      event.preventDefault();
      if (held) return;
      held = true;
      element.classList.add('pressed');
      element.setPointerCapture?.(event.pointerId);
      onDown();
    });
    const release = () => {
      if (!held) return;
      held = false;
      element.classList.remove('pressed');
      onUp();
    };
    element.addEventListener('pointerup', release);
    element.addEventListener('pointercancel', release);
    element.addEventListener('lostpointercapture', release);
  }

  function deadzone(value = 0) { return Math.abs(value) < 0.12 ? 0 : Number(value.toFixed(3)); }

  function readGamepad(gamepad) {
    const b = gamepad.buttons;
    const pressed = (i) => Boolean(b[i]?.pressed);
    return {
      lx: deadzone(gamepad.axes[0]), ly: deadzone(gamepad.axes[1]), rx: deadzone(gamepad.axes[2]), ry: deadzone(gamepad.axes[3]),
      lt: b[6]?.value || 0, rt: b[7]?.value || 0,
      buttons: {
        a: pressed(0), b: pressed(1), x: pressed(2), y: pressed(3), lb: pressed(4), rb: pressed(5),
        view: pressed(8), menu: pressed(9), up: pressed(12), down: pressed(13), left: pressed(14), right: pressed(15),
      },
    };
  }

  function pollGamepad() {
    state.gamepadLoop = 0;
    if (state.role !== 'remote') return; // the PC host never polls controllers
    let gamepad = null;
    try {
      gamepad = [...(navigator.getGamepads?.() || [])].find(Boolean);
    } catch {
      // Some browsers refuse the Gamepad API on plain-HTTP pages; touch controls still work.
    }
    if (gamepad) {
      state.physicalPad = readGamepad(gamepad);
      sendPad();
    }
    state.gamepadLoop = requestAnimationFrame(pollGamepad);
  }

  function startGamepadLoop() { if (!state.gamepadLoop) state.gamepadLoop = requestAnimationFrame(pollGamepad); }

  let resetStickKnob = () => {};

  function initController() {
    if (!window.isSecureContext) {
      $('#controllerState').textContent = 'Touch controller ready';
      $('#controllerHelp').textContent = 'Touch controls work here. For a Bluetooth controller paired to your phone, reopen this page with HTTPS (see the PC setup guide).';
    }
    $$('[data-gp-button]').forEach((button) => {
      const key = button.dataset.gpButton;
      bindHold(button, () => { state.virtualPad.buttons[key] = true; sendPad(); }, () => { state.virtualPad.buttons[key] = false; sendPad({ notify: false }); });
    });
    $$('[data-gp-axis]').forEach((button) => {
      const key = button.dataset.gpAxis;
      bindHold(button, () => { state.virtualPad[key] = 1; sendPad(); }, () => { state.virtualPad[key] = 0; sendPad({ notify: false }); });
    });

    const stick = $('#leftStick');
    const knob = stick.querySelector('.stick-knob');
    let stickPointer = null;
    const moveStick = (event) => {
      const rect = stick.getBoundingClientRect();
      const dx = (event.clientX - (rect.left + rect.width / 2)) / (rect.width * 0.32);
      const dy = (event.clientY - (rect.top + rect.height / 2)) / (rect.height * 0.32);
      const length = Math.hypot(dx, dy);
      const x = length > 1 ? dx / length : dx;
      const y = length > 1 ? dy / length : dy;
      state.virtualPad.lx = Number(x.toFixed(3));
      state.virtualPad.ly = Number(y.toFixed(3));
      knob.style.transform = `translate(calc(-50% + ${x * 30}px), calc(-50% + ${y * 30}px))`;
      sendPad();
    };
    resetStickKnob = () => { stickPointer = null; knob.style.transform = 'translate(-50%,-50%)'; };
    const releaseStick = () => {
      if (stickPointer === null) return;
      resetStickKnob();
      state.virtualPad.lx = 0;
      state.virtualPad.ly = 0;
      sendPad({ notify: false });
    };
    stick.addEventListener('pointerdown', (event) => { stickPointer = event.pointerId; stick.setPointerCapture(event.pointerId); moveStick(event); });
    stick.addEventListener('pointermove', (event) => { if (stickPointer === event.pointerId) moveStick(event); });
    stick.addEventListener('pointerup', releaseStick);
    stick.addEventListener('pointercancel', releaseStick);
    stick.addEventListener('lostpointercapture', releaseStick);

    window.addEventListener('gamepadconnected', (event) => { $('#controllerState').textContent = `${event.gamepad.id.slice(0, 30)} connected`; toast('Bluetooth controller detected'); });
    window.addEventListener('gamepaddisconnected', () => {
      $('#controllerState').textContent = 'Virtual controller ready';
      state.physicalPad = emptyPad();
      sendPad({ notify: false });
    });
  }

  // --- Signaling events and UI wiring -----------------------------------------

  socket.on('signal', acceptSignal);

  socket.on('remote-ready', () => {
    if (state.role !== 'host') return;
    state.remotePresent = true;
    $('#hostPeerStatus').textContent = 'Phone paired — creating direct connection…';
    startHostOffer().catch(reportError);
  });

  socket.on('peer-paused', () => {
    if (state.role === 'host') $('#hostPeerStatus').textContent = 'Phone signaling interrupted — holding the session for 30 s…';
    if (state.role === 'remote') $('#remoteStatus').textContent = 'PC signaling interrupted — holding the session…';
  });

  socket.on('peer-resumed', () => {
    if (state.role === 'host') {
      state.remotePresent = true;
      if (peerHealthy()) $('#hostPeerStatus').textContent = 'Phone connected — controls ready';
      else startHostOffer().catch(reportError);
    }
    if (state.role === 'remote' && peerHealthy()) $('#remoteStatus').textContent = 'Connected to PC';
  });

  socket.on('peer-left', () => {
    if (state.role === 'host') {
      state.remotePresent = false;
      releaseAll();
      closePeer(); $('#hostPeerStatus').textContent = 'Phone disconnected — waiting for another phone'; $('#hostInputStatus').textContent = 'No control data received yet'; setPill('Waiting for phone', 'working');
    } else if (state.role === 'remote') {
      closePeer(); $('#remoteStatus').textContent = 'The PC ended the session.'; setPill('PC session ended');
    }
  });

  // Built-in bridge (native Windows server) notifications.
  socket.on('bridge-problem', (problem) => { if (state.windows.via === 'built-in') showBridgeProblem(problem); });
  socket.on('bridge-stopped', (info) => {
    if (state.windows.via !== 'built-in') return;
    state.windows.serverRefused = false;
    setWindowsInput(false, { reason: `The built-in input bridge stopped (${info?.message || 'unknown reason'}). Reconnecting…` });
  });

  socket.on('connect', () => {
    if (!state.role) { setPill('Ready'); return; }
    if (!state.code || !state.token) return;
    // Signaling reconnected: reclaim our room slot instead of re-pairing.
    socket.emit('session:resume', { code: state.code, role: state.role, token: state.token }, (result) => {
      if (state.role === 'host') {
        if (!result?.ok) {
          closePeer();
          state.remotePresent = false;
          toast('Signaling restarted — a new pairing code was created.');
          if (state.stream) createRoom();
          return;
        }
        state.remotePresent = Boolean(result.peer);
        if (state.remotePresent && !peerHealthy()) startHostOffer().catch(reportError);
        ensureWindowsInput();
      } else if (state.role === 'remote' && !result?.ok) {
        closePeer();
        clearSession();
        showJoinCard('The PC session expired — enter the code shown on the PC again.');
        setPill('Ready');
      }
    });
  });

  socket.on('disconnect', () => {
    if (!peerHealthy()) setPill('Signaling offline');
    // The built-in bridge lives in the server, so it is unreachable until signaling reconnects.
    if (state.role === 'host' && state.windows.via === 'built-in') {
      setWindowsInput(false, { reason: 'Lost the connection to the server; reconnecting…' });
    }
  });

  $('#hostChoice').addEventListener('click', chooseHost);
  $('#remoteChoice').addEventListener('click', chooseRemote);
  $('#joinForm').addEventListener('submit', joinRemote);
  $('#copyAddress').addEventListener('click', () => copyText('#lanAddress', 'Phone address'));
  $('#copyTailscale').addEventListener('click', () => copyText('#tailscaleAddress', 'Tailscale address'));
  $$('[data-video-mode]').forEach((button) => button.addEventListener('click', () => setVideoMode(button.dataset.videoMode)));
  $('#replaceShare').addEventListener('click', () => createHostSession(true).catch(reportError));
  $('#stopHost').addEventListener('click', stopHostSession);
  $('#retryWindowsInput').addEventListener('click', () => { state.windows.serverRefused = false; ensureWindowsInput(); });
  $('#testWindowsInput').addEventListener('click', testWindowsInput);
  $('#monitorSelect').addEventListener('change', (event) => { state.monitorChosenByUser = true; selectMonitor(Number(event.target.value)); });
  $('#disconnectButton').addEventListener('click', disconnectRemote);
  $('#fullscreenButton').addEventListener('click', () => { const target = $('#remoteConsole'); if (document.fullscreenElement) document.exitFullscreen?.(); else target.requestFullscreen?.().catch(() => {}); });
  $$('.mode-tab').forEach((button) => button.addEventListener('click', () => {
    $$('.mode-tab').forEach((tab) => tab.classList.toggle('active', tab === button));
    const controller = button.dataset.mode === 'controller';
    $('#touchControls').classList.toggle('hidden', controller);
    $('#controllerControls').classList.toggle('hidden', !controller);
  }));
  $('#arrowMapping').addEventListener('change', (event) => { toast(event.target.checked ? 'Arrow-key mapping selected.' : 'WASD mapping selected.'); sendPad({ notify: false }); });

  // Never leave keys held when the page is hidden or closed.
  document.addEventListener('visibilitychange', () => { if (document.hidden && state.role === 'remote') releaseRemoteInput(); });
  window.addEventListener('pagehide', () => {
    if (state.role === 'host') releaseAll();
    if (state.role === 'remote') releaseRemoteInput();
  });

  applyVideoMode(); // show the remembered Smooth/Sharp choice
  initTouchpad(); initController();
})();
