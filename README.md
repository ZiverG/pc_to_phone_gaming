# LAN Screen Controller

A local-network WebRTC app that lets a phone view a PC display and send touch, keyboard, pointer, and Bluetooth-controller input back to that PC.

## What it does

- The **PC host** deliberately selects a display/window/tab using the browser's built-in share picker. Video is sent peer-to-peer to the phone over WebRTC.
- The **phone remote** connects using a six-character pairing code, shows the live video, and offers a touch trackpad plus a landscape game controller.
- A Bluetooth controller paired with the **phone** is detected through the browser Gamepad API and its buttons/sticks are sent over the same WebRTC data channel (reliable and ordered, so presses and releases are never lost or reordered).
- On Windows, the included input bridge turns that control data into keyboard and mouse input using `SendInput` with hardware scan codes, so it also works in many games that read raw/DirectInput keyboard input.

No screen content or controls are sent to a cloud service. The Node server only relays the initial WebRTC handshake within your local network.

## Requirements

- Windows 10/11 PC with Node.js 18+
- PC and phone connected to the same trusted Wi-Fi/LAN (Ethernet for the PC is ideal)
- Chrome, Edge or Opera on the PC, and a modern mobile browser (Chrome on Android is the most reliable)

## Start it

### Option 1: directly on Windows (simplest)

```powershell
npm install
npm start
```

On the PC, open `http://localhost:3000` and choose **This PC is the host**. The page shows the address and code for the phone. On the phone, open that address, choose **Phone remote**, and enter the code.

Phone input is passed to Windows automatically: the server's built-in input bridge starts as soon as the PC page starts sharing. No extra terminal or button is needed.

### Option 2: Docker

```powershell
.\scripts\start-docker.ps1
```

(or `npm run docker:up`). The launcher:

1. finds this PC's LAN address and prints the phone address,
2. if Tailscale is signed in, publishes the app in your tailnet for use away from home (see [Use it away from home](#use-it-away-from-home-tailscale); skip with `-NoTailscale`),
3. starts the **Windows input agent** in its own window (installing Node dependencies first if needed). Docker's Linux container cannot press keys or move the mouse on Windows, so this agent does it,
4. builds and starts the container with Docker Compose.

Open `http://localhost:3000` on the PC and the printed address on the phone. Press `Ctrl+C` to stop Compose; the launcher then also stops the agent it started. With `-Detached` everything keeps running in the background; close the agent's window to stop it, and run `docker --context desktop-linux compose down` to remove the container.

If you start the container another way, run the agent yourself in a second terminal in this folder: `npm install` (once), then `npm run agent`. The PC page connects to it by itself within a few seconds.

Windows will normally ask whether Node may communicate on private networks; allow **Private networks** so the phone can reach it.

Settings such as `PUBLIC_URL`, `HTTPS_KEY`, and `HTTPS_CERT` can be put in a `.env` file in the project folder (see `.env.example`). Real environment variables take precedence.

## Use it away from home (Tailscale)

With [Tailscale](https://tailscale.com) on the PC and the phone, the phone can view and control the PC from anywhere (for example on mobile data) without opening anything to the internet.

One-time setup:

1. Install Tailscale on the PC and on the phone, and sign in on both with the same account.
2. In the Tailscale admin console, under **DNS**, keep **MagicDNS** on and enable **HTTPS Certificates**. This records the PC's tailnet name (like `desktop-abc.tail1234.ts.net`) in public certificate-transparency logs.
3. Start the app with `.\scripts\start-docker.ps1` (with `npm start`, run `npm run tailscale` once instead). This:
   - publishes the app inside your tailnet as `https://<pc>.<tailnet>.ts.net` with `tailscale serve`. It stays set up, so the address never changes;
   - adds one Windows Firewall rule (Windows asks for permission once) so the phone can reach a small STUN responder on UDP 3478, from Tailscale addresses only. This is what lets the video connect directly across Tailscale.
4. On the phone, with Tailscale on, open the printed `https://…ts.net` address, choose **Phone remote**, and enter the code.

The PC page lists both phone addresses (**Same Wi-Fi** and **Anywhere**), and both screens show the link in use: `Link: Local network` or `Link: Tailscale`.

- The `https://` address makes the phone page a secure page, so a Bluetooth controller paired to the phone works over Tailscale (no mkcert needed).
- **Smooth / Sharp** (PC page toolbar) chooses what the video keeps when bandwidth runs short: the frame rate (Smooth, default, best for games) or full resolution (Sharp, best for text).
- Streaming uses several megabits per second, so watch your mobile data. If the link is slow, `tailscale ping <phone>` shows whether Tailscale found a direct path or relays the traffic.
- On the PC itself, keep opening `http://localhost:3000`.
- If you sign in to Tailscale after starting the app, start it again.
- To undo: `tailscale serve reset`, and in an administrator PowerShell `Remove-NetFirewallRule -DisplayName 'LAN Screen Controller STUN (Tailscale)'`.
- Advanced: `TAILSCALE_IP` and `TAILSCALE_URL` override what is detected (the Docker launcher sets them for the container); `STUN_RESPONDER=0` turns the STUN responder off.

## Is my input reaching Windows?

Both screens show it:

- **PC page — "Windows input"** (under the pairing code):
  - `ON · input agent` or `ON · built-in bridge`: phone input is being passed to Windows. **Test Windows input** moves the cursor a few pixels and back to prove it.
  - `OFF`: phone input is ignored; the text below says why and what to do. The page keeps retrying by itself, so once the agent is running it switches to ON without any click.
  - The toolbar counts phone events received and sent to Windows, and shows a red warning when phone input arrives while Windows input is OFF.
- **Phone — chips under the video:**
  - `Controls: connected`: the direct link that carries your input to the PC is open.
  - `PC input: ON / OFF`: whether the PC is passing your input to Windows (with the reason when it is not).

### Troubleshooting

| What you see | What to do |
| --- | --- |
| PC: `OFF — No Windows input agent is running…` | Using Docker: start it with `.\scripts\start-docker.ps1`, or run `npm run agent` in this folder. The page connects by itself. |
| PC: `OFF — The Windows input agent stopped…` | Its window was closed or it crashed. Start `npm run agent` again and read any error in its window. |
| PC: `OFF` although the agent is running | Open the PC page as `http://localhost:3000` (not via another computer). If you changed the port, set `APP_PORT` for the agent. |
| Phone: `Controls: not connected` while video plays | Wait a moment; if it stays, tap **Disconnect** and pair again. |
| Works on the desktop but not in one game/app | That window runs as administrator; Windows blocks input to it. The PC page shows this warning. Start the agent (or `npm start`) from an administrator terminal. |
| Input stops when the PC is locked or a UAC prompt is open | Windows blocks all injected input there; unlock the PC / answer the prompt on the PC. |
| Phone: `PC input: ON`, but nothing happens | Use **Test Windows input** on the PC page; if it fails, the message says why. |
| Over Tailscale the page loads, but video never connects | Run `npm run tailscale` and accept the firewall prompt, and make sure the app was started after signing in to Tailscale. |
| No **Anywhere** address on the PC page | Tailscale isn't signed in on the PC, or HTTPS isn't enabled for the tailnet yet; the launcher prints which. |

Keep the PC page open (it may be minimized); closing it stops sharing and input.

## HTTPS for phone Bluetooth controllers

The W3C Gamepad API is a secure-context feature. `localhost` on the PC counts as secure, but an `http://192.168…` address opened on a phone might not allow `navigator.getGamepads()`. Touch controls still work on HTTP; use HTTPS for reliable Bluetooth Xbox/PlayStation controller support on the phone.

The server has built-in HTTPS support: set `HTTPS_KEY` and `HTTPS_CERT` to a trusted PEM private key and PEM certificate. For a personal LAN, [`mkcert`](https://github.com/FiloSottile/mkcert) is a practical option. Create the certificate in the `certs` folder (it is git- and Docker-ignored):

```powershell
# Use your PC's actual LAN address, then trust mkcert's root CA on the phone too.
mkdir certs
mkcert -cert-file certs\cert.pem -key-file certs\key.pem 192.168.1.25 localhost 127.0.0.1
```

- **Native:** `$env:HTTPS_CERT = "$PWD\certs\cert.pem"; $env:HTTPS_KEY = "$PWD\certs\key.pem"; npm start`
- **Docker:** `.\scripts\start-docker.ps1` detects `certs\cert.pem` and `certs\key.pem`, mounts them read-only, and prints an `https://` phone address. Use `-CertDir <folder>` for another location.

Then open `https://localhost:3000` on the PC and the printed `https://…` address on the phone. Install the mkcert root CA on the phone and trust it so the browser recognizes the page as secure. For anything beyond a personal LAN, use a real, publicly trusted certificate.

## Windows input details

- **Input agent** (`npm run agent`): listens only on `127.0.0.1:3210` and only accepts this app's page opened on this PC (`localhost` or this PC's own address, on port `APP_PORT`, default 3000). `INPUT_AGENT_ORIGINS` adds exact origins (comma-separated). Required with Docker.
- **Built-in bridge** (native `npm start` on Windows): only a page opened on this PC may use it; other devices on the LAN, including the phone, cannot. Set `BUILTIN_INPUT_BRIDGE=0` to turn it off and always use the agent.
- Both run `host/input-bridge.ps1` in the interactive Windows session. Held keys and buttons are released automatically when the phone disconnects, the WebRTC link drops, the host page closes, or the agent/bridge stops.
- `INPUT_BRIDGE_DRY_RUN=1` makes the bridge log what it would press instead of pressing it (both pages then show "dry run").

**Multiple monitors:** while Windows input is ON, a **Control target** menu appears when the PC has more than one display. Phone taps are mapped onto that monitor; it is pre-selected automatically when the shared screen's resolution matches exactly one display. Share an entire screen for accurate clicks: when a window or tab is shared, the host page warns that taps still map onto the whole selected monitor.

## Controls

### Phone touch mode

- Drag on the video: move the mouse to that point (touches on the black letterbox bars are ignored)
- Tap: left click
- Two-finger tap: right click
- Mouse buttons (hold for drag) and scroll strip: explicit mouse actions
- Keyboard field: types text on the PC, including capitals, punctuation, and other languages; Backspace, Enter, Tab, and arrow keys are sent as key presses

### Phone gamepad mode

- On-screen left stick / D-pad: WASD or arrow keys (toggle in the UI)
- A: Space, B: Escape, X: Q, Y: E
- LB/RB: Q/E, LT/RT: left/right mouse button
- Menu: Enter, View: Tab

Buttons that share a key (X and LB, Y and RB) hold it until both are released.

For a Bluetooth Xbox/PlayStation controller paired to the phone, press any controller button after it connects. The browser exposes it to the page, which sends the matching sticks/triggers/buttons to the PC. It can be used together with the on-screen controls. Browser and Android device support varies by controller and OS.

### Reconnecting

If the phone or PC briefly loses its connection to the signaling server, the pairing is held for 30 seconds and resumes automatically without re-entering the code. If the phone reloads the page, enter the same code again. If the PC's session expires, the host page creates a new code.

## Native Xbox/XInput games

Web pages cannot create a Windows Xbox controller on their own. For games that accept **only XInput**, install and run a trusted virtual-controller driver such as ViGEmBus and connect the `gamepad` messages in `host/input-bridge.ps1` to a virtual-controller bridge (for example Python `vgamepad`). The app already transports the full gamepad state; the included default bridge maps it to keyboard/mouse so it works without a driver.

## Testing

- `npm test` (a few seconds, no browser): the STUN responder, the Tailscale endpoints, and that phones relayed by `tailscale serve` can never drive Windows input.
- `npm run test:e2e` runs the real server and agent with the bridge in dry-run mode and drives headless Chrome/Edge browsers (a PC host page and an emulated phone) through every input type, both input paths, auto-connect, agent restarts, and a phone on "another network" (no LAN path, as over Tailscale). It never injects real input and refuses to run while a real agent is running. Requires Windows with Chrome or Edge (`CHROME_PATH` to override).

## Security and limitations

- Use only a trusted LAN. Anyone who learns the active pairing code and can reach this server can request a connection. Failed code attempts are rate-limited per device.
- A host always chooses the capture source locally; phone users cannot start capture themselves.
- Only a page opened on the PC itself can turn on Windows input; LAN devices cannot drive the input bridge or agent directly, and neither can phones relayed by `tailscale serve`.
- Over Tailscale the app is published only inside your tailnet (not on the internet); every device in the tailnet can open the page, and the pairing code is still required.
- The pairing code and room disappear when the server stops or both sides have been disconnected for 30 seconds.
- For internet use, add HTTPS plus authenticated signaling and a TURN server. Do not expose this development server directly to the internet.
- Display capture and mobile autoplay policies are browser controlled. Keep the host tab open while streaming.

## Project layout

```
server.js                  Signaling/static server and built-in bridge (this PC only)
public/                    Single-page PC host + mobile remote UI
host/input-bridge.ps1      Persistent Windows keyboard/mouse bridge (SendInput)
host/bridge-process.js     Starts the bridge and validates input events (shared)
host/input-agent.js        Loopback-only agent for Docker and Windows desktop input
host/stun-server.js        STUN responder on the PC's Tailscale address (WebRTC over Tailscale)
host/tailscale.js          Tailscale address / published-URL helpers
scripts/start-docker.ps1   Docker launcher (LAN address, Tailscale, input agent, optional HTTPS)
scripts/tailscale-setup.ps1  Publishes the app in your tailnet + firewall rule for STUN
test/server.test.js        Fast tests (npm test)
test/e2e-input.js          End-to-end input test (dry run, headless browsers)
```
