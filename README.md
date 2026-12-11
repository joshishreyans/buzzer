<img src="client/brand/icon.svg" width="88" alt="Buzzer logo">

# Buzzer

A quiz buzzer that runs on your laptop over local Wi-Fi. It needs no internet, and the winner is whoever **tapped first**, not whoever has the best ping.

## Easiest: buzzer.exe (Windows)
Double-click `buzzer.exe`. The host screen opens in the browser and the QR code is on it. Keep the black window open while you play; close it to stop. Nothing needs installing, on the laptop or the phones.

Build it yourself (on a machine with Node 25.5 or newer):
```
npm install
npm run build:exe
```
The file appears in `dist/buzzer.exe` (about 100 MB, because it contains the Node runtime). Build on a Mac to get a Mac version.

Windows SmartScreen may warn the first time, because the file isn't code-signed: click **More info → Run anyway**.

## Run from source
Requires Node.js 23.6 or newer (it runs the TypeScript directly).
```
npm install
npm start
```
- **Host screen:** open `http://localhost:8080/host` on the laptop and put it on the projector.
- **Players:** scan the QR code on the host screen, type a name (and team), and tap.
- If Windows asks about the firewall, allow **Private networks**.
- Port busy? Run `PORT=8081 npm start` (PowerShell: `$env:PORT=8081; npm start`).

### Host keys
`N` next question · `O` open (armed mode) · `C` correct · `W` wrong (passes to next in queue) · `L` lock · `P` projector view

### Modes
- **Free buzz:** buzzers open as soon as you press *Next question*. Players can buzz while you read.
- **Armed:** buzzers stay shut while you read. *Open* unlocks every phone at the same instant (synced clocks). Anyone who taps early is locked out for 250 ms.

## How it stays fair
1. Each phone pings the laptop 4×/s and estimates the offset between its clock and the laptop's (NTP-style, using the lowest-latency samples).
2. A tap is stamped with the browser's touch-event time (`event.timeStamp`) and converted to laptop time.
3. After the first buzz arrives, the server waits briefly (30–150 ms, based on the slowest player's ping) for buzzes that were tapped earlier but arrived later, then names the winner.
4. Claimed times are only trusted within what that phone's measured ping can explain, so a modified phone can't claim it tapped impossibly early.
5. The host screen shows the margin ("beat Bob by 23 ms") and each phone's ping and sync quality.

Limitation: touchscreens differ in how fast they report a tap (roughly 20–70 ms between phone models). No software can measure that, so the app doesn't correct for it.

## Network tips
- Best: a cheap travel router on 5 GHz. It doesn't need internet.
- Also fine: the laptop's own Mobile Hotspot, or venue Wi-Fi without **client isolation** (guest networks often block phones from reaching the laptop).
- If phones can't connect, turn off band steering / "smart connect" on the router.
- Phone screens may dim after a while. Plain-HTTP pages can't keep a phone awake, so ask players to raise their screen timeout.

## Safety
The buzzer is meant for a trusted room, but it still defends itself against a mischievous player on the same Wi-Fi:
- Host controls only work on the laptop, and only from the buzzer's own pages, so a website open in another tab can't take them over.
- Up to 40 players; each phone gets a few connections and a message rate limit, so one device can't flood the game.
- A player removed by the host can't rejoin from that phone for 2 minutes.
- Bad or oversized messages are dropped without stopping the game.

Limits live in `server/guard.ts`.

## Development
```
npm test          # unit, security and fairness-simulation tests
npm run check     # TypeScript type check
npm run icons     # regenerate the logo files from scripts/brand.mjs
npm run build:exe # build dist/buzzer.exe
```
CI runs the tests and type check on every push (`.github/workflows/ci.yml`).

## Tests
Includes a simulation: 8 clients with randomly skewed clocks and 2–80 ms one-way latency (+ jitter) buzz 20 ms apart. Typical result: synced ranking 12/12 rounds fully correct, ranking by arrival time 0–2/12.
