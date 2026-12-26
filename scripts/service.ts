// Runs the agent as a background service on this Mac, using launchd. It's a
// per-user service: texting and the Claude login only work while you're logged in.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { readConfig } from "../src/config.ts";

export const LABEL = "local.incident-agent";
const NEEDED = ["node", "git", "npm", "vercel", "t3"];

export type ServiceOptions = {
  root?: string;               // the repo
  home?: string;
  path?: string;               // where the service looks for commands
  uid?: number;
  launchctl?: (args: string[]) => void; // throws if launchctl says no
  sleep?: (ms: number) => Promise<void>;
};

function settings(options: ServiceOptions) {
  const uid = options.uid ?? process.getuid!();
  const home = options.home ?? homedir();
  return {
    root: options.root ?? join(import.meta.dirname, ".."),
    plist: join(home, "Library", "LaunchAgents", `${LABEL}.plist`),
    domain: `gui/${uid}`,
    service: `gui/${uid}/${LABEL}`,
    launchctl: options.launchctl
      ?? ((args: string[]) => void execFileSync("launchctl", args, { stdio: "pipe" })),
    sleep: options.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms))),
  };
}

export async function install(options: ServiceOptions = {}): Promise<string> {
  const { root, plist, domain, service, launchctl, sleep } = settings(options);

  // Better to hear about a problem now than to find it in a log later.
  const config = readConfig(join(root, "incident.config.json"));
  if (!config.phoneNumber) throw new Error("Add phoneNumber to incident.config.json first.");

  // launchd starts with almost no PATH, so hand it the one from this terminal.
  // npm adds node_modules folders while it runs a script, which don't belong.
  const folders = (options.path ?? process.env.PATH ?? "")
    .split(delimiter).filter((folder) => folder && !folder.includes("node_modules"));
  const found = new Map(NEEDED.map((name) => [name, folders.map((f) => join(f, name)).find((f) => existsSync(f))]));
  const missing = NEEDED.filter((name) => !found.get(name));
  if (missing.length > 0) throw new Error(`Can't find ${missing.join(", ")} on your PATH.`);

  const log = join(root, "data", "service.log");
  mkdirSync(join(root, "data"), { recursive: true });
  mkdirSync(join(plist, ".."), { recursive: true });
  // The node on the PATH, not this one's real location, which changes on upgrade.
  writeFileSync(plist, plistText(found.get("node")!, root, folders.join(delimiter), log));

  // Stop an earlier install first. There may not be one.
  try {
    launchctl(["bootout", service]);
  } catch {
    // It wasn't running.
  }
  // launchd can take a moment to let go of the old one.
  for (let tries = 1; ; tries++) {
    try {
      launchctl(["bootstrap", domain, plist]);
      break;
    } catch (error) {
      if (tries >= 5) throw error;
      await sleep(1000);
    }
  }
  return `Installed. It's running now, and starts again when you log in. Its log is ${log}`;
}

export function uninstall(options: ServiceOptions = {}): string {
  const { plist, service, launchctl } = settings(options);
  try {
    launchctl(["bootout", service]);
  } catch (error) {
    // Fine if it wasn't running. If it still is, don't pretend it's gone.
    let running = true;
    try {
      launchctl(["print", service]);
    } catch {
      running = false;
    }
    if (running) throw error;
  }
  rmSync(plist, { force: true });
  return "Removed. Your settings and incidents are still here.";
}

export function plistText(node: string, root: string, path: string, log: string): string {
  const text = (value: string) =>
    `<string>${value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")}</string>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>${text(LABEL)}
  <key>ProgramArguments</key>
  <array>
    ${text(node)}
    ${text(join(root, "src", "main.ts"))}
  </array>
  <key>WorkingDirectory</key>${text(root)}
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>${text(path)}
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>60</integer>
  <key>StandardOutPath</key>${text(log)}
  <key>StandardErrorPath</key>${text(log)}
</dict>
</plist>
`;
}
