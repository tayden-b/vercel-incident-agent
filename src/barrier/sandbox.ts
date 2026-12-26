// The barrier: a macOS sandbox around anything that runs code we don't trust
// (the investigating Claude session, and a fix branch's checks). The system
// enforces it, so it holds whatever the code inside has been told to do.
//
// Everything is denied unless listed here. So the Vercel login, the keychain,
// SSH keys, the rest of your files and this repo's answers can't be read.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const SANDBOX_EXEC = "/usr/bin/sandbox-exec";

export type Walls = {
  write: string[];          // folders it may read and change
  read?: string[];          // other folders or files it may only read
  proxyPort: number;        // the only way to the internet (see proxy.ts and gateway.ts)
  localhost?: boolean;      // may run and call its own servers, as tests do
  closedPorts?: number[];   // local ports that stay shut even then
};

// Programs and system files. Nothing in here belongs to a person.
const SYSTEM = [
  "/usr", "/bin", "/sbin", "/System", "/dev", "/private/etc",
  "/private/var/db/timezone", "/private/var/select",
  "/Library/Developer", "/Library/Apple", "/Applications/Xcode.app/Contents/Developer",
  // Not Homebrew's etc or var, which can hold settings with keys in them.
  ...["bin", "sbin", "Cellar", "opt", "lib", "libexec", "share", "include", "Frameworks"]
    .map((folder) => `/opt/homebrew/${folder}`),
  // Homebrew's node needs these to start.
  ...["openssl.cnf", "cert.pem", "certs"].map((name) => `/opt/homebrew/etc/openssl@3/${name}`),
  "/opt/homebrew/etc/ca-certificates",
];

export function profile(walls: Walls): string {
  const paths = (kind: string, list: string[]) =>
    list.map((path) => `(${kind} ${JSON.stringify(path)})`).join(" ");
  // Node itself, wherever it was installed.
  const node = dirname(dirname(realpathSync(process.execPath)));
  const write = walls.write.map((path) => realpathSync(path));
  const read = [...SYSTEM, node, ...(walls.read ?? []).filter(existsSync).map((path) => realpathSync(path))];

  return [
    "(version 1)",
    "(deny default)",
    `(import "system.sb")`,
    "(allow process-exec process-fork)",
    "(allow process-info* (target same-sandbox))",
    "(allow signal (target same-sandbox))",
    "(allow sysctl-read)",
    "(allow pseudo-tty)",
    `(allow file-ioctl (subpath "/dev"))`,
    // Whether a file exists, never what's in it.
    "(allow file-read-metadata)",
    `(allow file-read* (literal "/") ${paths("subpath", [...read, ...write])})`,
    `(allow file-write* ${paths("subpath", write)} (literal "/dev/null") (literal "/dev/tty") (regex #"^/dev/(ttys|fd/)"))`,
    // Git settings and hooks run programs, and T3 and this agent run git outside
    // the sandbox. So the code inside can't write any, here or in a repo it makes.
    ...write.flatMap((folder) => {
      const inside = "^" + folder.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return [
        // Nor move the folder aside, or make it look like a bare repo, whose
        // settings would sit where they can be written.
        `(deny file-write* (literal ${JSON.stringify(folder)}))`,
        `(deny file-write* (regex #"${inside}/[Hh][Ee][Aa][Dd]$"))`,
        `(deny file-write* (literal ${JSON.stringify(join(folder, ".git"))}))`,
        `(deny file-write* (regex #"${inside}/(.*/)?\\.git/(config|config\\.worktree|commondir|hooks)($|/)"))`,
        `(deny file-write* (regex #"${inside}/.+/\\.git($|/)"))`,
      ];
    }),
    `(allow network-outbound (remote ip "localhost:${walls.proxyPort}"))`,
    ...(walls.localhost ? [
      // Build tools talk to their own workers this way.
      `(allow network-bind network-inbound network-outbound ${write.map((path) => `(subpath ${JSON.stringify(path)})`).join(" ")})`,
      `(allow network-bind network-inbound (local ip "localhost:*"))`,
      `(allow network-outbound (remote ip "localhost:*"))`,
      // Last, because the last rule that matches wins.
      ...(walls.closedPorts ?? []).map((port) => `(deny network-outbound (remote ip "localhost:${port}"))`),
    ] : []),
  ].join("\n");
}

// The command and arguments that run `command` inside the walls.
export function inside(walls: Walls, command: string, args: string[]): [string, string[]] {
  assertBarrier();
  return [SANDBOX_EXEC, ["-p", profile(walls), command, ...args]];
}

// A throwaway home and temp folder, so nothing is read from or left in yours.
// The environment is built from nothing: tokens and agents in ours don't follow.
export function scratch(proxyUrl: string): { dir: string; env: Record<string, string>; remove: () => void } {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "incident-scratch-")));
  const home = join(dir, "home");
  const temp = join(dir, "tmp");
  mkdirSync(home);
  mkdirSync(temp);
  const env: Record<string, string> = {
    PATH: `${process.env.PATH ?? ""}:${dirname(process.execPath)}:/usr/bin:/bin`,
    HOME: home,
    TMPDIR: temp,
    LANG: process.env.LANG ?? "en_US.UTF-8",
    SHELL: "/bin/sh",
    HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl, http_proxy: proxyUrl, https_proxy: proxyUrl,
    NO_PROXY: "localhost,127.0.0.1,::1", no_proxy: "localhost,127.0.0.1,::1",
    NEXT_TELEMETRY_DISABLED: "1",
    xcrun_nocache: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "incident-agent", GIT_AUTHOR_EMAIL: "incident-agent@localhost",
    GIT_COMMITTER_NAME: "incident-agent", GIT_COMMITTER_EMAIL: "incident-agent@localhost",
  };
  return { dir, env, remove: () => rmSync(dir, { recursive: true, force: true }) };
}

// With no barrier, nothing untrusted runs.
export function assertBarrier(): void {
  if (process.platform !== "darwin" || !existsSync(SANDBOX_EXEC)) {
    throw new Error("There's no barrier on this computer (it needs macOS), so this code won't be run.");
  }
  const tried = spawnSync(SANDBOX_EXEC, ["-p", "(version 1)(allow default)", "/usr/bin/true"]);
  if (tried.status !== 0) throw new Error("macOS wouldn't start the barrier, so this code won't be run.");
}
