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
- Port busy? The buzzer tries 8080, then 8081–8085. Or pick one: `PORT=8081 npm start` (PowerShell: `$env:PORT=8081; npm start`).

### Host keys
`N` next question · `O` open (armed mode) · `C` correct · `W` wrong (passes to next in queue) · `L` lock · `U` or `Ctrl+Z` undo · `A` reveal the answer · `←` `→` move through the question list · `R` results podium · `P` projector view

### Modes
- **Free buzz:** buzzers open as soon as you press *Next question*. Players can buzz while you read.
- **Armed:** buzzers stay shut while you read. *Open* unlocks every phone at the same instant (synced clocks). Anyone who taps early is locked out for 250 ms.

### Game features (Settings on the host screen)
- **Saved automatically.** Players, scores and settings are saved after every change, so closing the window or restarting the laptop doesn't lose the night. Phones rejoin as the same player. *New game* clears players and scores (settings and Wi-Fi stay). The file lives in `%APPDATA%\Buzzer\game.json` (or set `BUZZER_DATA`).
- **Wi-Fi QR.** Enter the network name and password and the host screen and projector show two QR codes: *1 · Join the Wi-Fi*, *2 · Join the game*.
- **Time to answer.** After someone buzzes, a countdown shows on the host, projector and their phone. Optionally, time's up counts as wrong and passes to the next player.
- **Undo.** Reverses the last *Correct*, *Wrong*, score edit, *Reset scores*, removal or block (the player comes back with their score when their phone rejoins).
- **Remove or block.** In the Players list, ✕ removes a player: their phone says so and one tap joins again. ⊘ blocks the phone: it can't rejoin (even after a reload or restart, or a new game) until you press *Unblock* under *Blocked phones*.
- **Team sounds.** Each team (or teamless player) gets its own buzz sound on the laptop: short MP3 clips in `client/sounds/`, listed in `client/sounds.js`. They are levelled to the same loudness and cut off after 3 seconds. Pick one from the menu next to a team on the scoreboard (it plays a preview). The clips are not in git; [client/sounds/SOURCES.md](client/sounds/SOURCES.md) says where to download each one, and a missing clip plays as a beep. To add a clip, drop the MP3 in `client/sounds/` and add a line to `SOUNDS`; append new ones at the end so saved games keep their picks.
- **One buzz per team.** The first teammate to tap answers for the team; a wrong answer puts the whole team out for that question.
- **Questions on the projector.** Load a question list in the *Questions* panel (a .txt or .csv file, or paste it): one question per line, with the answer after a `|` or a tab, or two columns in a spreadsheet saved as CSV. *Next question* steps through the list and the projector shows each question. The host sees the answer blurred (hover to peek); *Reveal* shows it on the projector. The list is saved with the game.
- **Team colours and emoji.** Players pick a colour and an emoji when they join (or get one nobody else has). Teammates share the first player's pick. The first player to join a team is its **captain** (marked on their phone and in the host's player list).
- **Edit after joining.** *Edit* at the top of the phone changes your name, or moves you to another team (or none). The team captain can also rename the team for everyone and change its colour and emoji. If the captain leaves, the next player who joined that team takes over. It shows around the phone screen, next to names in the queue and scores, and on the podium.
- **Results podium.** *Results* shows the top three rising onto a podium with confetti and the winner's buzz sound, then awards: *Fastest finger* (best average buzz time, 3+ buzzes), *Lightning reflexes* (fastest single buzz), *Sharpshooter* (best accuracy, 3+ answers), *Trigger happy* (most wrong answers) and *Buzz addict* (most buzzes). Phones show each player's final place. *Reset scores* clears the stats too.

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
- A phone the host blocks stays out until the host unblocks it. Blocking goes by the phone's network address, so a determined player could get back in by changing networks.
- Bad or oversized messages are dropped without stopping the game.

Limits live in `server/guard.ts`.

What changed in each version: [RELEASE_NOTES.md](RELEASE_NOTES.md).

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
