// Builds dist/buzzer.exe (or dist/buzzer on macOS/Linux): Node runtime + server + pages in one file.
import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as ResEdit from "resedit";
import { ASSETS } from "../server/index.ts";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const dist = join(root, "dist");
rmSync(dist, { recursive: true, force: true });
mkdirSync(dist);

// 1. Bundle server + npm deps into one CommonJS file (SEA's main script).
await build({
  entryPoints: [join(root, "server/main.ts")],
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node22",
  outfile: join(dist, "bundle.cjs"),
  // Optional native speedups for `ws`; it works without them.
  external: ["bufferutil", "utf-8-validate"],
  logLevel: "warning",
});

// 2. Embed the web pages as SEA assets, keyed by their path (same keys the server looks up).
const exe = join(dist, process.platform === "win32" ? "buzzer.exe" : "buzzer");
function warn(a) {
  console.warn("Skipping missing file " + a + " (that sound will play as a beep).");
  return true;
}
const config = {
  main: join(dist, "bundle.cjs"),
  output: exe,
  disableExperimentalSEAWarning: true,
  useCodeCache: false,
  // Sound clips are kept out of git, so a fresh clone may not have them: embed what exists.
  assets: Object.fromEntries(ASSETS.filter((a) => existsSync(join(root, a)) || !warn(a)).map((a) => [a, join(root, a)])),
};
writeFileSync(join(dist, "sea-config.json"), JSON.stringify(config, null, 2));

// 3. Let Node build the executable.
execFileSync(process.execPath, ["--build-sea", join(dist, "sea-config.json")], { stdio: "inherit" });
rmSync(join(dist, "sea-config.json"));
rmSync(join(dist, "bundle.cjs"));

// 4. Windows: brand the exe (icon + name shown in Explorer and Task Manager).
if (process.platform === "win32") {
  const pe = ResEdit.NtExecutable.from(readFileSync(exe), { ignoreCert: true });
  const res = ResEdit.NtExecutableResource.from(pe);
  const ico = ResEdit.Data.IconFile.from(readFileSync(join(root, "client/brand/app.ico")));
  for (const g of ResEdit.Resource.IconGroupEntry.fromEntries(res.entries)) {
    ResEdit.Resource.IconGroupEntry.replaceIconsForResource(res.entries, g.id, g.lang, ico.icons.map((i) => i.data));
  }
  const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
  const [vi] = ResEdit.Resource.VersionInfo.fromEntries(res.entries);
  if (vi) {
    const strings = { FileDescription: "Buzzer", ProductName: "Buzzer", InternalName: "buzzer", OriginalFilename: "buzzer.exe", CompanyName: "", LegalCopyright: "" };
    for (const lang of vi.getAllLanguagesForStringValues()) vi.setStringValues(lang, strings);
    const [a, b, c] = version.split(".").map(Number);
    vi.setFileVersion(a, b, c, 0, 1033);
    vi.setProductVersion(a, b, c, 0, 1033);
    vi.outputToResourceEntries(res.entries);
  }
  res.outputResource(pe);
  writeFileSync(exe, Buffer.from(pe.generate()));
}
console.log(`\nBuilt ${exe}`);
