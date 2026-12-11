import { networkInterfaces } from "node:os";

/** LAN IPv4 addresses, private ranges first (likely Wi-Fi / hotspot). */
export function lanAddresses(): string[] {
  const out: string[] = [];
  for (const [name, list] of Object.entries(networkInterfaces())) {
    for (const a of list ?? []) {
      if (a.family !== "IPv4" || a.internal) continue;
      if (/vethernet|virtualbox|vmware|docker|wsl|hyper-v/i.test(name)) continue;
      out.push(a.address);
    }
  }
  const score = (ip: string) =>
    ip.startsWith("192.168.137.") ? 0 // Windows Mobile Hotspot
    : ip.startsWith("192.168.") ? 1
    : ip.startsWith("10.") ? 2
    : /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ? 3
    : 4;
  return out.sort((a, b) => score(a) - score(b));
}

export function isLoopback(addr: string | undefined): boolean {
  if (!addr) return false;
  return addr === "::1" || addr.startsWith("127.") || addr.startsWith("::ffff:127.");
}
