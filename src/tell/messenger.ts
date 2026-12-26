// The real Messenger: sends an iMessage through macOS Messages.app to the one
// phone number configured in incident.config.json. There is no way to pass or
// override the recipient number at send time.
import { spawn } from "node:child_process";
import { readConfig } from "../config.ts";
import type { Messenger } from "../types.ts";

export const DEFAULT_SEND_TIMEOUT_MS = 15_000;
const MAX_OUTPUT_BYTES = 1024 * 1024;

export type CommandResult = {
  stdout: string;
  stderr: string;
  exitCode: number;
};

export type RunCommand = (
  command: string,
  args: string[],
  options?: { timeoutMs?: number },
) => Promise<CommandResult>;

export type MessengerOptions = {
  // Settings file to read phoneNumber from. Defaults to "incident.config.json".
  configFile?: string;
  // Stand-in command runner for tests so nothing is really sent.
  run?: RunCommand;
  // How long to wait for Messages.app to accept the send command.
  timeoutMs?: number;
};

// Recipient and body arrive via argv (never interpolated into AppleScript), so
// untrusted log text or quotes can never alter the script.
export const IMESSAGE_SCRIPT_LINES = [
  "on run argv",
  "set targetNumber to item 1 of argv",
  "set messageText to item 2 of argv",
  'tell application "Messages"',
  "set targetAccount to 1st account whose service type = iMessage",
  "set targetParticipant to participant targetNumber of targetAccount",
  "send messageText to targetParticipant",
  "end tell",
  "end run",
] as const;

export function buildOsascriptArgs(phoneNumber: string, text: string): string[] {
  const args: string[] = [];
  for (const line of IMESSAGE_SCRIPT_LINES) {
    args.push("-e", line);
  }
  // "--" ends option parsing so a message starting with "-" isn't read as a flag.
  args.push("--", phoneNumber, text);
  return args;
}

// Runs a CLI command directly (no shell interpolation) with a hard timeout.
export const runOsascriptCommand: RunCommand = (command, args, options = {}) => {
  const timeoutMs = options.timeoutMs ?? DEFAULT_SEND_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let timedOut = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
    };

    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };

    const collect = (chunks: Buffer[], isStdout: boolean) => (chunk: Buffer) => {
      if (isStdout) {
        stdoutBytes += chunk.length;
        if (stdoutBytes > MAX_OUTPUT_BYTES) return;
      } else {
        stderrBytes += chunk.length;
        if (stderrBytes > MAX_OUTPUT_BYTES) return;
      }
      chunks.push(chunk);
    };

    child.stdout.on("data", collect(stdoutChunks, true));
    child.stderr.on("data", collect(stderrChunks, false));

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      killTimer = setTimeout(() => {
        if (child.exitCode === null) child.kill("SIGKILL");
      }, 1_000);
      killTimer.unref();
    }, timeoutMs);

    child.on("error", (error) => {
      fail(new Error(`Could not run ${command}: ${error.message}`));
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (timedOut) {
        reject(new Error(`${command} timed out after ${timeoutMs}ms`));
        return;
      }
      resolve({
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        exitCode: code ?? 1,
      });
    });
  });
};

export function createMessenger(options: MessengerOptions = {}): Messenger {
  const configFile = options.configFile ?? "incident.config.json";
  const config = readConfig(configFile);
  const targetNumber = validatePhoneNumber(config.phoneNumber, configFile);
  const usesRealOsascript = options.run === undefined;
  const run = options.run ?? runOsascriptCommand;
  const timeoutMs = options.timeoutMs ?? DEFAULT_SEND_TIMEOUT_MS;

  return {
    async send(text: string): Promise<void> {
      const cleanText = text.trim();
      if (cleanText.length === 0) {
        throw new Error("Refused to send an empty text message.");
      }
      if (usesRealOsascript && process.platform !== "darwin") {
        throw new Error("Sending iMessages through Messages.app is only supported on macOS.");
      }

      const args = buildOsascriptArgs(targetNumber, cleanText);
      const result = await run("osascript", args, { timeoutMs });
      if (result.exitCode !== 0) {
        const detail = sanitizeErrorDetail(result.stderr || result.stdout, targetNumber);
        throw new Error(
          `Could not send iMessage (exit ${result.exitCode})${detail ? `: ${detail}` : ""}`,
        );
      }
    },
  };
}

function validatePhoneNumber(raw: string | undefined, configFile: string): string {
  if (!raw || raw.trim().length === 0) {
    throw new Error(`No phoneNumber is set in ${configFile}. Add the number that should receive texts.`);
  }
  const trimmed = raw.trim();
  if (!/^\+?[0-9][0-9\s()-]{5,24}$/.test(trimmed)) {
    throw new Error(`Bad settings in ${configFile}: phoneNumber must be a valid phone number.`);
  }
  const digits = trimmed.replace(/\D/g, "");
  if (digits.length < 7 || digits.length > 15) {
    throw new Error(`Bad settings in ${configFile}: phoneNumber must have between 7 and 15 digits.`);
  }
  return trimmed;
}

// Keep error messages short and never leak the configured phone number into logs.
function sanitizeErrorDetail(raw: string, phoneNumber: string): string {
  const digits = phoneNumber.replace(/\D/g, "");
  let detail = raw.replace(/\s+/g, " ").trim();
  if (detail.includes(phoneNumber)) {
    detail = detail.split(phoneNumber).join("[redacted]");
  }
  if (digits.length >= 7 && detail.includes(digits)) {
    detail = detail.split(digits).join("[redacted]");
  }
  return detail.slice(0, 300);
}
