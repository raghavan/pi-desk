/**
 * Watches what the Mac app actually does on the network.
 *
 *   npm run check:network                the app with the recorded agent (no model call)
 *   npm run check:network -- --real-pi   the app with the real Pi, left idle (no prompt, so no model call)
 *   npm run check:network -- --bundle    the built Pi Desk.app instead of the source
 *
 * It starts the app hidden, lets it run its self-check (which opens a file in
 * the reader, starts the language server and switches projects), and all the
 * while lists the network sockets of every process the app started, ten times
 * a second. It passes only if every connection seen was to this machine and
 * nothing listened on an address other machines could reach.
 *
 * The rules that stop traffic are tested where they live (`npm test`, the
 * app's self-check). This looks from the outside, at sockets the operating
 * system reports, so it does not depend on those rules being right.
 *
 * What it cannot see: a connection that opens and closes between two looks
 * (a tenth of a second). The one thing that is *supposed* to use the network,
 * Pi's request to the model you signed in to, only happens when you send a
 * prompt, which this check never does.
 */
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { runAppCheck } from "./app-check.ts";

export interface Seen {
  process: string;
  /** "TCP" or "UDP". */
  protocol: string;
  /** The socket as lsof prints it, e.g. "127.0.0.1:51234->127.0.0.1:51599". */
  endpoint: string;
  /** Why it is fine, or why it is not. */
  verdict: "loopback" | "outside" | "listening-on-all";
}

const LOOPBACK = /^(127\.\d+\.\d+\.\d+|\[::1\]|localhost)$/;
const hostOf = (address: string) => address.slice(0, address.lastIndexOf(":"));

/** Decide about one socket. A connection is judged by its far end; a listener by the address it is bound to. */
export function judge(endpoint: string): Seen["verdict"] | "ignore" {
  const [local = "", remote] = endpoint.split("->");
  if (remote !== undefined) return LOOPBACK.test(hostOf(remote)) ? "loopback" : "outside";
  const host = hostOf(local);
  if (LOOPBACK.test(host)) return "loopback";
  // "*:port" is bound to every address. For TCP that would be a server other machines can reach.
  return host === "*" ? "listening-on-all" : "outside";
}

/** Every process started, directly or not, by `root`. */
function family(root: number): number[] {
  const rows = execFileSync("ps", ["-axo", "pid=,ppid="]).toString().trim().split("\n");
  const children = new Map<number, number[]>();
  for (const row of rows) {
    const [pid, ppid] = row.trim().split(/\s+/).map(Number);
    if (pid === undefined || ppid === undefined) continue;
    children.set(ppid, [...(children.get(ppid) ?? []), pid]);
  }
  const all: number[] = [];
  const queue = [root];
  while (queue.length > 0) {
    const pid = queue.shift()!;
    all.push(pid);
    queue.push(...(children.get(pid) ?? []));
  }
  return all;
}

function sockets(pids: number[]): Array<Omit<Seen, "verdict">> {
  let out: string;
  try {
    // -n -P: numbers, not names (a name lookup would itself be network traffic). -a: both conditions must hold.
    out = execFileSync("lsof", ["-nP", "-i", "-a", "-p", pids.join(",")], { stdio: ["ignore", "pipe", "ignore"] }).toString();
  } catch (err) {
    out = (err as { stdout?: Buffer }).stdout?.toString() ?? ""; // lsof exits 1 when a process has no sockets
  }
  const seen: Array<Omit<Seen, "verdict">> = [];
  for (const line of out.split("\n").slice(1)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 9) continue;
    seen.push({ process: cols[0] ?? "?", protocol: cols[7] ?? "?", endpoint: cols[8] ?? "?" });
  }
  return seen;
}

export async function watchApp(options: { bundle?: boolean; realPi?: boolean }): Promise<{ seen: Seen[]; looks: number; checksPassed: boolean }> {
  const found = new Map<string, Seen>();
  let looks = 0;
  let timer: NodeJS.Timeout | undefined;
  const result = await runAppCheck({
    ...options,
    onSpawn: (pid) => {
      timer = setInterval(() => {
        looks++;
        for (const socket of sockets(family(pid))) {
          const verdict = judge(socket.endpoint);
          // A UDP socket bound to no address is not a connection; note it only if it is ever connected.
          if (verdict === "ignore" || (socket.protocol === "UDP" && verdict === "listening-on-all")) continue;
          // Ports differ on every run and every connection; one entry per process and kind is enough to report.
          const key = `${socket.process} ${socket.protocol} ${verdict} ${verdict === "loopback" ? "" : socket.endpoint}`;
          if (!found.has(key)) found.set(key, { ...socket, verdict });
        }
      }, 100);
    },
  });
  clearInterval(timer);
  return { seen: [...found.values()], looks, checksPassed: result.exitCode === 0 && result.checks.length > 0 };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const realPi = process.argv.includes("--real-pi");
  const { seen, looks, checksPassed } = await watchApp({ bundle: process.argv.includes("--bundle"), realPi });
  const bad = seen.filter((s) => s.verdict !== "loopback");
  console.log(`Watched the app${realPi ? " with the real Pi, idle" : " with the recorded agent"}: ${looks} looks at its sockets.`);
  for (const s of seen.filter((x) => x.verdict === "loopback")) console.log(`  ok    ${s.process.padEnd(10)} ${s.protocol}  this machine only (e.g. ${s.endpoint})`);
  for (const s of bad) console.log(`  FAIL  ${s.process.padEnd(10)} ${s.protocol}  ${s.endpoint}  — ${s.verdict === "outside" ? "a connection to another machine" : "listening on every address"}`);
  if (!checksPassed) console.log("  FAIL  the app's own self-check did not pass, so it may not have exercised everything (npm run app:check)");
  if (seen.length === 0) console.log("  FAIL  no sockets were seen at all, so the watch was not working");
  const ok = bad.length === 0 && checksPassed && seen.length > 0;
  console.log(ok ? "Network check passed: nothing left this machine." : "Network check failed.");
  process.exitCode = ok ? 0 : 1;
}
