# Release notes

## 0.3.1 — 13 December 2026

- **Two built-in buzz sounds:** *Buzzer* (classic game-show buzzer) and *Ding ding* (bell). They're original, made by `scripts/make-buzzers.mjs`, so they ship with the app and work straight from GitHub.
- New teams get sounds that are actually present first, so a fresh download no longer gives everyone a beep. Missing meme clips are marked *(beep)* in the host's sound menu.
- README: new *Buzz sounds* section on downloading the meme clips and adding your own.

---

## 0.3.0 — 12 December 2026

### Questions on the projector
- Load a question list in the new **Questions** panel: a .txt or .csv file, or paste it in. One question per line, with the answer after a `|` or a tab (or two spreadsheet columns saved as CSV).
- **Next question** steps through the list, and the projector shows "Question 3 of 20" with the question in large text.
- On the laptop the answer is blurred until you hover over it, so it stays hidden even if the screen is mirrored. **Reveal** (`A`) shows it on the projector in green.
- `←` and `→` move back and forward through the list without starting a new round.
- The list is saved with the game, and *New game* starts it again from the top.

### Results podium and awards
- **Results** (`R`) shows the final standings on the projector. Third place rises first, then second, then first, followed by confetti in the winners' colours and the winner's buzz sound.
- Awards are given out from what happened during the game:
  - **Fastest finger**: best average buzz time (3+ buzzes)
  - **Lightning reflexes**: fastest single buzz
  - **Sharpshooter**: best accuracy (3+ answers)
  - **Trigger happy**: most wrong answers
  - **Buzz addict**: most buzzes
- Every phone shows that player's final place, for example "2nd, out of 6".
- Tied scores share a place. *Reset scores* also clears the stats.

### Team colours and emoji
- When joining, players pick one of 10 colours and one of 24 emoji. Anyone who skips this gets ones nobody else is using.
- The colour frames the phone screen, and the emoji and colour show next to names in the queue, scoreboard, player list, projector and podium.

### Team captains and editing after joining
- Phones have an **Edit** button. Anyone can change their name, switch teams, or leave a team.
- The first player to join a team is its **captain**, shown with a badge on their phone and in the host's player list. Only the captain can rename the team (it changes for every teammate) and change the team's colour and emoji.
- If the captain leaves, the next player who joined that team takes over. Captains are remembered after a restart.

### Remove or block
- **Remove (✕):** the player is taken out, and their phone says "Removed — tap to join again". There's no lockout any more.
- **Block (⊘):** the phone can't rejoin, even after a reload, a restart of the buzzer or a new game, until you press **Unblock** in the new *Blocked phones* list.
- Undo works for both.

### Fixes
- A removed player could not rejoin for 2 minutes, and the host had no way to let them back in.
- A phone that had joined once never showed the join screen again, so names could not be changed.

---

## 0.2.0 — 12 December 2026

### Game features
- **Saved automatically.** Players, scores and settings are saved after every change, so the night survives closing the window or restarting the laptop. Phones rejoin as the same player.
- **Wi-Fi QR code.** Enter the network name and password, and the host screen and projector show two QR codes: join the Wi-Fi, then join the game.
- **Time to answer.** An optional countdown after someone buzzes, on the host, projector and their phone. Time's up can count as a wrong answer.
- **Undo** (`U` or `Ctrl+Z`) for correct, wrong, score edits, reset scores and removals.
- **One buzz per team.** The first teammate to tap answers for the team, and a wrong answer puts the whole team out for that question.
- **New game** clears players and scores but keeps settings and Wi-Fi.

### Team sounds
- Each team picks its buzz sound from a menu on the scoreboard, with a preview.
- Sounds are short MP3 clips, levelled to the same loudness and cut off after 3 seconds.
- The clips are not stored in git. `client/sounds/SOURCES.md` lists where to download each one, and a missing clip plays as a beep.

### Fixes
- A busy port no longer crashes the buzzer; it moves on to the next free port.
- The player list no longer swallows clicks while it refreshes.

---

## 0.1.0 — 11 December 2026

First release.
- Local-network buzzer: the laptop runs the game, and players join from their phone's browser by scanning a QR code. No app and no internet needed.
- **Fair judging.** Phones sync their clocks with the laptop and stamp the moment of the tap, so a slower Wi-Fi connection doesn't lose a close race. The host sees who was first and by how many milliseconds.
- **Free buzz** and **Armed** modes. In Armed mode every phone unlocks at the same instant, and an early tap locks that phone out briefly.
- Host screen with scoreboard, players and connection quality, and a full-screen projector view.
- `buzzer.exe` for Windows: double-click to start.
- Safety: host controls only work on the laptop itself, other websites can't control the game, and the game is protected against message floods and too many connections.
