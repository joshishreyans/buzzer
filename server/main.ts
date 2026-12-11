// Entry point for `npm start` and for buzzer.exe.
import { spawn } from "node:child_process";
import { isSea } from "node:sea";
import { createInterface } from "node:readline";
import { homedir } from "node:os";
import { join } from "node:path";
import { startServer } from "./index.ts";

const fixedPort = Number(process.env.PORT) || 0;

/** Where the game is saved between runs. Override with BUZZER_DATA=path/to/game.json. */
function dataFile(): string {
  if (process.env.BUZZER_DATA) return process.env.BUZZER_DATA;
  const dir =
    process.platform === "win32" ? join(process.env.APPDATA ?? join(homedir(), "AppData", "Roaming"), "Buzzer")
    : process.platform === "darwin" ? join(homedir(), "Library", "Application Support", "Buzzer")
    : join(process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"), "buzzer");
  return join(dir, "game.json");
}

async function main() {
  // Try 8080, then the next few ports if another program is using it.
  const ports = fixedPort ? [fixedPort] : [8080, 8081, 8082, 8083, 8084, 8085];
  let srv: Awaited<ReturnType<typeof startServer>> | null = null;
  for (const port of ports) {
    try {
      srv = await startServer({ port, dataFile: dataFile() });
      break;
    } catch (e: any) {
      if (e?.code !== "EADDRINUSE") throw e;
    }
  }
  if (!srv) throw new Error(`Ports ${ports.join(", ")} are all busy. Close the other buzzer window and try again.`);

  // Save the latest state however the window is closed.
  const s = srv;
  process.on("exit", () => s.flush());
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"] as const) process.on(sig, () => process.exit(0));

  const hostUrl = `http://localhost:${srv.port}/host`;
  if (process.env.BUZZER_NO_BROWSER !== "1") openBrowser(hostUrl);
  console.log("  Keep this window open while you play. Close it to stop the buzzer.\n");
}

function openBrowser(url: string) {
  const [cmd, args] =
    process.platform === "win32" ? ["cmd", ["/c", "start", "", url]]
    : process.platform === "darwin" ? ["open", [url]]
    : ["xdg-open", [url]];
  try {
    spawn(cmd, args as string[], { stdio: "ignore", detached: true, windowsHide: true }).on("error", () => {}).unref();
  } catch {}
}

main().catch((e) => {
  console.error("\n  Could not start the buzzer:", e?.message ?? e);
  if (isSea()) {
    // Keep the window open so a double-click user can read the error.
    console.error("\n  Press Enter to close.");
    createInterface({ input: process.stdin }).once("line", () => process.exit(1));
  } else {
    process.exit(1);
  }
});
