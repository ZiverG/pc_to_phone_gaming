# LAN Screen Controller

A local-network WebRTC app that lets a phone view a PC display and send touch, keyboard, pointer, and Bluetooth-controller input back to that PC.

## What it does

- The **PC host** deliberately selects a display/window/tab using the browser's built-in share picker. Video is sent peer-to-peer to the phone over WebRTC.
- The **phone remote** connects using a six-character pairing code, shows the live video, and offers a touch trackpad plus a landscape game controller.
- A Bluetooth controller paired with the **phone** is detected through the browser Gamepad API and its buttons/sticks are sent over the same low-latency WebRTC data channel.
- On Windows, the included input bridge turns that control data into keyboard and mouse actions. Its default gamepad profile works with games/apps that accept keyboard input.

No screen content or controls are sent to a cloud service. The Node server only relays the initial WebRTC handshake within your local network.

## Requirements

- Windows 10/11 PC with Node.js 18+
- PC and phone connected to the same trusted Wi-Fi/LAN (Ethernet for the PC is ideal)
- Chrome or Edge on the PC, and a modern mobile browser (Chrome on Android is the most reliable)

## Start it

```powershell
npm install
npm start
```

For the most reliable Windows input handling, start the local input agent in a second Windows Terminal:

```powershell
npm run agent
```

On the PC host page, click **Enable Windows controls**. It confirms that the input agent is available before forwarding phone controls.

### Run with Docker

```powershell
docker build -t lan-screen-controller .
docker run --rm --name lan-screen-controller -p 3000:3000 `
  -e PUBLIC_URL=http://192.168.1.25:3000 lan-screen-controller
```

Replace `192.168.1.25` with the PC's LAN address. Open `http://localhost:3000` on the PC and the `PUBLIC_URL` address on the phone.

### Run with Docker Compose

Use the included launcher to find the active PC LAN address and start Compose:

```powershell
.\scripts\start-docker.ps1
```

In a second Windows Terminal in this project folder, start the Windows input agent:

```powershell
npm run agent
```

It prints the phone address automatically. To run in the background, use `.\scripts\start-docker.ps1 -Detached`. The same launcher is available as `npm run docker:up`.

Open `http://localhost:3000` on the PC and the printed phone address on the phone. On the PC host page, click **Enable Windows controls**; its status must say that the local agent is connected. Press `Ctrl+C` in the Compose terminal to stop the app; run `docker --context desktop-linux compose down` to remove the stopped container. Stop the agent with `Ctrl+C` in its own terminal.

Windows will normally ask whether Node may communicate on private networks; allow **Private networks** so the phone can reach it.

On the PC, open `http://localhost:3000`. The page shows the LAN URL to type into the phone. On the phone, open that LAN URL, choose **Phone remote**, and enter the code shown on the PC.

### HTTPS for phone Bluetooth controllers

The W3C Gamepad API is a secure-context feature. `localhost` on the PC counts as secure, but an `http://192.168…` address opened on a phone might not allow `navigator.getGamepads()`. Touch controls will still work on HTTP; use HTTPS for reliable Bluetooth Xbox/PlayStation controller support on the phone.

The server has built-in HTTPS support: set `HTTPS_KEY` and `HTTPS_CERT` to a trusted PEM private key and PEM certificate before starting it. For a personal LAN, [`mkcert`](https://github.com/FiloSottile/mkcert) is a practical option:

```powershell
# Create a certificate for your PC's actual LAN address, then trust mkcert's CA on the phone too.
mkcert 192.168.1.25 localhost
$env:HTTPS_CERT = "$PWD\192.168.1.25+1.pem"
$env:HTTPS_KEY = "$PWD\192.168.1.25+1-key.pem"
npm start
```

Replace `192.168.1.25` with the address printed by this app. Install the mkcert root CA on the phone and trust it for the browser to recognize the HTTPS page as secure. Then use the printed `https://…` phone address. For anything beyond a personal LAN, use a real, publicly trusted certificate.

### Enable Windows input control

Run `npm run agent` on the Windows PC, then click **Enable Windows controls** on the PC host page. The agent listens only on `127.0.0.1:3210` and runs `host/input-bridge.ps1` in the interactive Windows session. This is required when the web app runs in Docker because Docker Desktop's Linux container cannot inject keyboard or mouse events into the Windows desktop.

The host status line still shows received controls when the input agent is unavailable; they will not affect Windows until the agent connects.

## Controls

### Phone touch mode

- Drag in the video/trackpad area: move mouse
- Tap: left click
- Two-finger tap: right click
- Mouse buttons and scroll strip: explicit mouse actions
- Keyboard button: sends keys typed from the phone

### Phone gamepad mode

- On-screen left stick / D-pad: WASD or arrow keys (toggle in the UI)
- A: Space, B: Escape, X: Q, Y: E
- LB/RB: Q/E, LT/RT: left/right mouse button
- Menu: Enter, View: Tab

For a Bluetooth Xbox/PlayStation controller paired to the phone, press any controller button after it connects. The browser exposes it to the page, which sends the matching sticks/triggers/buttons to the PC. Browser and Android device support varies by controller and OS.

## Native Xbox/XInput games

Web pages cannot create a Windows Xbox controller on their own. For games that accept **only XInput**, install and run a trusted virtual-controller driver such as ViGEmBus and connect the `gamepad` messages in `host/input-bridge.ps1` to a virtual-controller bridge (for example Python `vgamepad`). The app already transports the full gamepad state; the included default bridge maps it to keyboard/mouse so it works without a driver.

## Security and limitations

- Use only a trusted LAN. Anyone who learns the active pairing code and can reach this server can request a connection.
- A host always chooses the capture source locally; phone users cannot start capture themselves.
- The pairing code and room disappear when the server/tab connection ends.
- For internet use, add HTTPS plus authenticated signaling and a TURN server. Do not expose this development server directly to the internet.
- Display capture and mobile autoplay policies are browser controlled. Keep the host tab open while streaming.

## Project layout

```
server.js                 Signaling/static server
public/                   Single-page PC host + mobile remote UI
host/input-bridge.ps1     Persistent Windows keyboard/mouse bridge
host/input-agent.js        Loopback-only agent for Docker and Windows desktop input
```
