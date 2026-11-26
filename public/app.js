/* global io */
(() => {
  const $ = (selector) => document.querySelector(selector);
  const $$ = (selector) => [...document.querySelectorAll(selector)];
  const socket = io();
  const state = { role: null, code: null, pc: null, channel: null, stream: null, remoteReady: false, bridge: false, inputTarget: null, gamepadLoop: 0, virtualPad: emptyPad(), lastPhysical: '', pendingCandidates: [] };
  const rtcConfig = { iceServers: [] }; // LAN-only by design. Add STUN/TURN for an internet deployment.

  function emptyPad() { return { lx: 0, ly: 0, rx: 0, ry: 0, lt: 0, rt: 0, buttons: { a:false,b:false,x:false,y:false,lb:false,rb:false,menu:false,view:false,up:false,down:false,left:false,right:false } }; }
  function setPill(text, mode = 'idle') { const el = $('#connectionPill'); el.dataset.state = mode; el.querySelector('span').textContent = text; }
  function toast(message) { const el = $('#toast'); el.textContent = message; el.classList.add('show'); clearTimeout(toast.timer); toast.timer = setTimeout(() => el.classList.remove('show'), 2800); }
  function switchScreen(id) { $$('.screen, #landing').forEach((el) => el.classList.add('hidden')); $(id).classList.remove('hidden'); }
  function signal(payload) { socket.emit('signal', payload); }
  function connectionState() { return state.pc?.connectionState || 'new'; }

  function makePeer() {
    closePeer();
    const pc = new RTCPeerConnection(rtcConfig);
    state.pc = pc;
    pc.onicecandidate = ({ candidate }) => { if (candidate) signal({ type: 'candidate', candidate }); };
    pc.onconnectionstatechange = () => {
      const current = connectionState();
      if (current === 'connected') {
        setPill('Direct link', 'live');
        if (state.role === 'host') $('#hostPeerStatus').textContent = 'Phone connected — direct WebRTC link live';
        if (state.role === 'remote') $('#remoteStatus').textContent = 'Connected to PC';
      }
      if (['failed', 'disconnected'].includes(current)) {
        setPill('Connection lost', 'idle');
        if (state.role === 'remote') $('#remoteStatus').textContent = 'Connection lost — reconnect from the phone';
      }
    };
    pc.ontrack = ({ streams }) => {
      $('#remoteVideo').srcObject = streams[0];
      $('#remoteEmpty').classList.add('hidden');
      $('#remoteVideo').play().catch(() => {});
    };
    pc.ondatachannel = (event) => attachChannel(event.channel);
    return pc;
  }

  function closePeer() {
    if (state.channel) { try { state.channel.close(); } catch {} }
    if (state.pc) { try { state.pc.close(); } catch {} }
    state.channel = null; state.pc = null; state.pendingCandidates = [];
  }

  async function addOrQueueCandidate(candidate) {
    if (!candidate) return;
    if (!state.pc || !state.pc.remoteDescription) { state.pendingCandidates.push(candidate); return; }
    await state.pc.addIceCandidate(candidate);
  }

  async function drainCandidates() {
    const candidates = state.pendingCandidates.splice(0);
    for (const candidate of candidates) await state.pc.addIceCandidate(candidate);
  }

  function attachChannel(channel) {
    state.channel = channel;
    channel.onopen = () => {
      state.remoteReady = true;
      if (state.role === 'remote') $('#remoteStatus').textContent = 'Connected to PC — controls ready';
      if (state.role === 'host') $('#hostPeerStatus').textContent = 'Phone connected — controls ready';
    };
    channel.onclose = () => { state.remoteReady = false; };
    if (state.role === 'host') {
      channel.onmessage = (event) => {
        let input;
        try { input = JSON.parse(event.data); } catch { return; }
        if (input.t === 'noop') return;
        $('#hostInputStatus').textContent = describeInput(input);
        forwardHostInput(input);
      };
    }
  }

  function describeInput(input) {
    if (input.t === 'gamepad') return `Controller input: ${Object.keys(input.buttons || {}).filter((key) => input.buttons[key]).join(', ') || 'sticks moving'}`;
    if (input.t === 'key') return `Keyboard: ${input.code} ${input.action}`;
    if (input.t === 'mouse') return `Mouse ${input.button} ${input.action}`;
    return 'Pointer input received';
  }

  async function createHostSession(replace = false) {
    if (!navigator.mediaDevices?.getDisplayMedia) throw new Error('This browser does not support screen capture. Use Chrome or Edge on the PC.');
    setPill('Selecting screen', 'working');
    const nextStream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: 60, max: 60 }, cursor: 'always' }, audio: false, preferCurrentTab: false });
    if (state.stream) state.stream.getTracks().forEach((track) => track.stop());
    state.stream = nextStream;
    $('#hostPreview').srcObject = nextStream;
    $('#hostEmpty').classList.add('hidden');
    $('#hostCaptureStatus').textContent = 'Ready to share';
    nextStream.getVideoTracks()[0].addEventListener('ended', () => {
      if (state.stream === nextStream) stopHostSession();
    }, { once: true });
    if (!replace) {
      socket.emit('host:create', (result) => {
        if (!result?.ok) return toast('Could not create pairing session.');
        state.code = result.code;
        $('#pairingCode').textContent = result.code;
        $('#hostPeerStatus').textContent = 'Waiting for a phone to enter the code';
        setPill('Waiting for phone', 'working');
      });
    } else {
      toast('Screen source changed. Reconnecting the phone…');
      if (state.remoteReady || state.pc) startHostOffer();
    }
  }

  async function startHostOffer() {
    if (!state.stream) return;
    const pc = makePeer();
    state.stream.getTracks().forEach((track) => pc.addTrack(track, state.stream));
    attachChannel(pc.createDataChannel('controls', { ordered: false, maxRetransmits: 0 }));
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    signal({ type: 'offer', sdp: pc.localDescription });
  }

  async function acceptSignal(payload) {
    if (!payload) return;
    try {
      if (payload.type === 'candidate') {
        await addOrQueueCandidate(payload.candidate);
      } else if (payload.type === 'offer' && state.role === 'remote') {
        const pc = makePeer();
        await pc.setRemoteDescription(payload.sdp);
        await drainCandidates();
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        signal({ type: 'answer', sdp: pc.localDescription });
      } else if (payload.type === 'answer' && state.role === 'host' && state.pc) {
        await state.pc.setRemoteDescription(payload.sdp);
        await drainCandidates();
      }
    } catch (error) { console.error(error); toast(`Connection issue: ${error.message}`); }
  }

  function sendInput(payload) {
    if (state.channel?.readyState === 'open') state.channel.send(JSON.stringify(payload));
  }

  async function localAgentAvailable() {
    try {
      const response = await fetch('http://127.0.0.1:3210/health');
      const result = await response.json();
      return Boolean(response.ok && result.ok);
    } catch {
      return false;
    }
  }

  function setControlsEnabled(target, message) {
    state.inputTarget = target;
    state.bridge = true;
    $('#bridgeNote').textContent = message;
    $('#startBridge').textContent = 'Windows controls enabled';
    $('#startBridge').disabled = true;
    toast('Windows keyboard and mouse control enabled');
  }

  function forwardHostInput(input) {
    if (!state.bridge) return;
    if (state.inputTarget === 'agent') {
      fetch('http://127.0.0.1:3210/input', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      }).then((response) => {
        if (!response.ok) throw new Error('Windows input agent rejected the command.');
      }).catch(() => {
        state.bridge = false;
        state.inputTarget = null;
        $('#bridgeNote').textContent = 'Windows input agent disconnected. Restart `npm run agent`, then enable controls again.';
        $('#startBridge').textContent = 'Enable Windows controls';
        $('#startBridge').disabled = false;
      });
      return;
    }
    if (state.inputTarget === 'server') socket.emit('host:input', input);
  }

  async function enableWindowsControls() {
    const button = $('#startBridge');
    button.disabled = true;
    button.textContent = 'Checking Windows controls…';

    if (await localAgentAvailable()) {
      setControlsEnabled('agent', 'Windows input agent connected on this PC.');
      return;
    }

    socket.emit('host:bridge:start', (result) => {
      if (result?.ok) {
        setControlsEnabled('server', result.alreadyRunning ? 'The built-in Windows input bridge is already running.' : 'The built-in Windows input bridge is running.');
        return;
      }
      state.bridge = false;
      state.inputTarget = null;
      $('#bridgeNote').textContent = 'Start `npm run agent` in a second Windows Terminal, then click this button again.';
      button.textContent = 'Enable Windows controls';
      button.disabled = false;
      toast(result?.error || 'Windows controls are unavailable.');
    });
  }

  async function getLanAddress() {
    const { protocol, hostname, port } = location;
    if (hostname !== 'localhost' && hostname !== '127.0.0.1') { $('#lanAddress').textContent = `${protocol}//${hostname}${port ? `:${port}` : ''}`; return; }
    try {
      const result = await fetch('/api/network').then((response) => response.json());
      $('#lanAddress').textContent = result.urls?.[0] || 'No LAN address found — use terminal address';
    } catch { $('#lanAddress').textContent = 'Use the phone address shown in terminal'; }
  }

  async function chooseHost() {
    state.role = 'host';
    switchScreen('#hostScreen'); getLanAddress();
    try { await createHostSession(); } catch (error) { toast(error.message); switchScreen('#landing'); state.role = null; setPill('Ready'); }
  }

  function chooseRemote() { state.role = 'remote'; switchScreen('#remoteScreen'); $('#joinCard').classList.remove('hidden'); $('#remoteConsole').classList.add('hidden'); $('#codeInput').focus(); }

  async function joinRemote(event) {
    event.preventDefault();
    const code = $('#codeInput').value.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (code.length !== 6) { $('#joinError').textContent = 'Enter all six characters.'; return; }
    $('#joinError').textContent = ''; setPill('Pairing', 'working');
    socket.emit('remote:join', code, (result) => {
      if (!result?.ok) { $('#joinError').textContent = result?.error || 'Unable to join this PC.'; setPill('Ready'); return; }
      state.code = code; $('#joinCard').classList.add('hidden'); $('#remoteConsole').classList.remove('hidden'); $('#remoteStatus').textContent = 'PC found — waiting for video…';
    });
  }

  function stopHostSession() {
    closePeer();
    if (state.stream) { state.stream.getTracks().forEach((track) => track.stop()); state.stream = null; }
    socket.emit('leave'); $('#hostPreview').srcObject = null; $('#hostEmpty').classList.remove('hidden');
    state.code = null; $('#pairingCode').textContent = '••••••'; $('#hostCaptureStatus').textContent = 'Session ended'; setPill('Ready'); switchScreen('#landing');
  }

  function disconnectRemote() { sendInput({ t:'gamepad', ...emptyPad() }); closePeer(); socket.emit('leave'); $('#remoteVideo').srcObject = null; state.code = null; setPill('Ready'); switchScreen('#landing'); }

  // --- Phone touchpad ----------------------------------------------------
  function setRemotePointer(event) {
    const rect = $('#trackpad').getBoundingClientRect();
    sendInput({ t: 'pointer', x: Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)), y: Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height)) });
  }
  function initTouchpad() {
    const trackpad = $('#trackpad'); let pointer = null;
    trackpad.addEventListener('pointerdown', (event) => { if (event.pointerType === 'mouse' && event.button !== 0) return; pointer = { id:event.pointerId, x:event.clientX, y:event.clientY, moved:false, at:performance.now() }; trackpad.setPointerCapture(event.pointerId); setRemotePointer(event); });
    trackpad.addEventListener('pointermove', (event) => { if (!pointer || pointer.id !== event.pointerId) return; if (Math.hypot(event.clientX-pointer.x,event.clientY-pointer.y)>8) pointer.moved=true; setRemotePointer(event); });
    trackpad.addEventListener('pointerup', (event) => { if (!pointer || pointer.id !== event.pointerId) return; const tap = !pointer.moved && performance.now()-pointer.at<260; pointer = null; if (tap) { sendInput({ t:'mouse', button:'left', action:'down' }); sendInput({ t:'mouse', button:'left', action:'up' }); } });
    trackpad.addEventListener('contextmenu', (event) => event.preventDefault());
    $$('.mouse-buttons button').forEach((button) => bindHold(button, () => ({ t:'mouse', button:button.dataset.mouse, action:'down' }), () => ({ t:'mouse', button:button.dataset.mouse, action:'up' })));
    $$('[data-wheel]').forEach((button) => button.addEventListener('click', () => sendInput({ t:'wheel', delta:Number(button.dataset.wheel) })));
    const keyboard = $('#keyboardInput');
    keyboard.addEventListener('keydown', (event) => { if (event.key === 'Unidentified') return; event.preventDefault(); sendInput({ t:'key', code:event.code, action:'down' }); sendInput({ t:'key', code:event.code, action:'up' }); });
    keyboard.addEventListener('input', (event) => { const char = event.data; if (!char || char.length !== 1) return; const code = char.match(/[a-z]/i) ? `Key${char.toUpperCase()}` : char === ' ' ? 'Space' : char.match(/[0-9]/) ? `Digit${char}` : null; if (code) { sendInput({ t:'key', code, action:'down' }); sendInput({ t:'key', code, action:'up' }); } keyboard.value = ''; });
  }

  // --- Virtual and physical controller ----------------------------------
  function sendPad() { sendInput({ t:'gamepad', ...state.virtualPad, arrows: $('#arrowMapping').checked }); }
  function bindHold(element, start, end) { element.addEventListener('pointerdown', (event) => { event.preventDefault(); element.classList.add('pressed'); element.setPointerCapture?.(event.pointerId); sendInput(start()); }); const release = () => { element.classList.remove('pressed'); sendInput(end()); }; element.addEventListener('pointerup', release); element.addEventListener('pointercancel', release); element.addEventListener('lostpointercapture', release); }
  function initController() {
    if (!window.isSecureContext) {
      $('#controllerState').textContent = 'Touch controller ready';
      $('#controllerHelp').textContent = 'Touch controls work here. For a Bluetooth controller paired to your phone, reopen this page with HTTPS (see the PC setup guide).';
    }
    $$('[data-gp-button]').forEach((button) => { const key = button.dataset.gpButton; bindHold(button, () => { state.virtualPad.buttons[key] = true; sendPad(); return { t:'noop' }; }, () => { state.virtualPad.buttons[key] = false; sendPad(); return { t:'noop' }; }); });
    $$('[data-gp-axis]').forEach((button) => { const key = button.dataset.gpAxis; bindHold(button, () => { state.virtualPad[key] = 1; sendPad(); return { t:'noop' }; }, () => { state.virtualPad[key] = 0; sendPad(); return { t:'noop' }; }); });
    const stick = $('#leftStick'); const knob = stick.querySelector('.stick-knob'); let stickPointer = null;
    const moveStick = (event) => { const rect = stick.getBoundingClientRect(); const dx = (event.clientX-(rect.left+rect.width/2))/(rect.width*.32); const dy = (event.clientY-(rect.top+rect.height/2))/(rect.height*.32); const length=Math.hypot(dx,dy); const x=length>1?dx/length:dx; const y=length>1?dy/length:dy; state.virtualPad.lx=Number(x.toFixed(3));state.virtualPad.ly=Number(y.toFixed(3));knob.style.transform=`translate(calc(-50% + ${x*30}px), calc(-50% + ${y*30}px))`;sendPad(); };
    stick.addEventListener('pointerdown',(event)=>{stickPointer=event.pointerId;stick.setPointerCapture(event.pointerId);moveStick(event)});stick.addEventListener('pointermove',(event)=>{if(stickPointer===event.pointerId)moveStick(event)});const resetStick=()=>{if(stickPointer===null)return;stickPointer=null;state.virtualPad.lx=0;state.virtualPad.ly=0;knob.style.transform='translate(-50%,-50%)';sendPad()};stick.addEventListener('pointerup',resetStick);stick.addEventListener('pointercancel',resetStick);stick.addEventListener('lostpointercapture',resetStick);
    window.addEventListener('gamepadconnected', (event) => { $('#controllerState').textContent = `${event.gamepad.id.slice(0, 30)} connected`; toast('Bluetooth controller detected'); });
    window.addEventListener('gamepaddisconnected', () => { $('#controllerState').textContent = 'Virtual controller ready'; state.lastPhysical=''; sendInput({ t:'gamepad', ...emptyPad(), arrows:$('#arrowMapping').checked }); });
    const pollGamepad = () => { const gamepad = [...(navigator.getGamepads?.() || [])].find(Boolean); if (gamepad && state.channel?.readyState === 'open') { const buttons = gamepad.buttons; const physical = { t:'gamepad', lx:deadzone(gamepad.axes[0]), ly:deadzone(gamepad.axes[1]), rx:deadzone(gamepad.axes[2]), ry:deadzone(gamepad.axes[3]), lt:buttons[6]?.value || 0, rt:buttons[7]?.value || 0, arrows:$('#arrowMapping').checked, buttons:{ a:!!buttons[0]?.pressed,b:!!buttons[1]?.pressed,x:!!buttons[2]?.pressed,y:!!buttons[3]?.pressed,lb:!!buttons[4]?.pressed,rb:!!buttons[5]?.pressed,view:!!buttons[8]?.pressed,menu:!!buttons[9]?.pressed,up:!!buttons[12]?.pressed,down:!!buttons[13]?.pressed,left:!!buttons[14]?.pressed,right:!!buttons[15]?.pressed } }; const encoded=JSON.stringify(physical); if(encoded!==state.lastPhysical){sendInput(physical);state.lastPhysical=encoded;} } state.gamepadLoop=requestAnimationFrame(pollGamepad); };
    state.gamepadLoop=requestAnimationFrame(pollGamepad);
  }
  function deadzone(value = 0) { return Math.abs(value) < .12 ? 0 : Number(value.toFixed(3)); }

  // --- Signaling events and UI wiring -----------------------------------
  socket.on('signal', acceptSignal);
  socket.on('remote-ready', () => { if (state.role === 'host') { $('#hostPeerStatus').textContent = 'Phone paired — creating direct connection…'; startHostOffer().catch((error) => toast(error.message)); } });
  socket.on('peer-left', () => {
    if (state.role === 'host') {
      forwardHostInput({ t:'gamepad', ...emptyPad() });
      closePeer(); $('#hostPeerStatus').textContent = 'Phone disconnected — waiting for another phone'; $('#hostInputStatus').textContent = 'No control data received yet'; setPill('Waiting for phone', 'working');
    } else if (state.role === 'remote') {
      closePeer(); $('#remoteStatus').textContent = 'The PC ended the session.'; setPill('PC session ended');
    }
  });
  socket.on('connect', () => { if (!state.role) setPill('Ready'); });
  socket.on('disconnect', () => setPill('Signaling offline'));

  $('#hostChoice').addEventListener('click', chooseHost);
  $('#remoteChoice').addEventListener('click', chooseRemote);
  $('#joinForm').addEventListener('submit', joinRemote);
  $('#copyAddress').addEventListener('click', async () => { try { await navigator.clipboard.writeText($('#lanAddress').textContent); toast('Phone address copied'); } catch { toast('Copy the address shown above'); } });
  $('#replaceShare').addEventListener('click', () => createHostSession(true).catch((error) => toast(error.message)));
  $('#stopHost').addEventListener('click', stopHostSession);
  $('#startBridge').addEventListener('click', enableWindowsControls);
  $('#disconnectButton').addEventListener('click', disconnectRemote);
  $('#fullscreenButton').addEventListener('click', () => { const target=$('#remoteConsole'); if(document.fullscreenElement)document.exitFullscreen?.();else target.requestFullscreen?.().catch(()=>{}); });
  $$('.mode-tab').forEach((button) => button.addEventListener('click', () => { $$('.mode-tab').forEach((tab)=>tab.classList.toggle('active',tab===button)); const controller=button.dataset.mode==='controller';$('#touchControls').classList.toggle('hidden',controller);$('#controllerControls').classList.toggle('hidden',!controller); }));
  $('#arrowMapping').addEventListener('change', (event) => { toast(event.target.checked ? 'Arrow-key mapping selected.' : 'WASD mapping selected.'); sendPad(); });
  initTouchpad(); initController();
})();
