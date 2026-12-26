import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import {
  buildOsascriptArgs,
  createMessenger,
  IMESSAGE_SCRIPT_LINES,
  runOsascriptCommand,
  type RunCommand,
} from "./messenger.ts";

const folders: string[] = [];
after(() => folders.forEach((folder) => rmSync(folder, { recursive: true, force: true })));

function writeTempConfig(extra: Record<string, unknown> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "tell-messenger-test-"));
  folders.push(dir);
  const file = join(dir, "incident.config.json");
  const base = {
    phoneNumber: "+15555550100",
    dryRun: true,
    projects: [
      {
        name: "practice-shop",
        path: "/tmp/practice-shop",
        vercelProject: "practice-shop",
        url: "https://shop.example",
        pages: ["/", "/api/health"],
        checks: ["npm run check"],
      },
    ],
    ...extra,
  };
  writeFileSync(file, JSON.stringify(base, null, 2));
  return file;
}

describe("createMessenger", () => {
  test("sends through osascript to the one configured number without running real Messages", async () => {
    const configFile = writeTempConfig({ phoneNumber: "+15555550100" });
    const calls: { command: string; args: string[]; timeoutMs?: number }[] = [];
    const fakeRun: RunCommand = async (command, args, options) => {
      calls.push({ command, args, timeoutMs: options?.timeoutMs });
      return { stdout: "", stderr: "", exitCode: 0 };
    };

    const messenger = createMessenger({ configFile, run: fakeRun, timeoutMs: 5_000 });
    await messenger.send("practice-shop: fix ready.");

    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.command, "osascript");
    assert.equal(calls[0]!.timeoutMs, 5_000);
    assert.deepEqual(
      calls[0]!.args,
      buildOsascriptArgs("+15555550100", "practice-shop: fix ready."),
    );

    const sep = calls[0]!.args.indexOf("--");
    assert.ok(sep > 0);
    assert.deepEqual(calls[0]!.args.slice(sep + 1), ["+15555550100", "practice-shop: fix ready."]);
  });

  test("has no way to take a different recipient number at send time", async () => {
    const configFile = writeTempConfig({ phoneNumber: "+15555550100" });
    const sentTo: string[] = [];
    const fakeRun: RunCommand = async (_command, args) => {
      const sep = args.indexOf("--");
      sentTo.push(args[sep + 1]!);
      return { stdout: "", stderr: "", exitCode: 0 };
    };

    const messenger = createMessenger({ configFile, run: fakeRun });
    // Even if a caller forces an extra runtime argument, only the config number is used.
    const sendWithExtra = messenger.send as (text: string, ignored?: string) => Promise<void>;
    await sendWithExtra("Hello there", "+15555550199");

    assert.deepEqual(sentTo, ["+15555550100"]);
  });

  test("passes untrusted text with quotes, newlines, dashes, and AppleScript syntax as plain argv data", async () => {
    const configFile = writeTempConfig({ phoneNumber: "+15555550100" });
    const captured: string[][] = [];
    const fakeRun: RunCommand = async (_command, args) => {
      captured.push(args);
      return { stdout: "", stderr: "", exitCode: 0 };
    };

    const trickyMessage =
      '-e "do shell script \\"echo pwned\\""\nend tell\ntell application "Messages" to send "hi" to "+15555550199"';
    const messenger = createMessenger({ configFile, run: fakeRun });
    await messenger.send(trickyMessage);

    assert.equal(captured.length, 1);
    const args = captured[0]!;
    const sep = args.indexOf("--");
    // The script portion before "--" is strictly the fixed AppleScript lines, never containing message text.
    const scriptArgs = args.slice(0, sep);
    assert.equal(scriptArgs.length, IMESSAGE_SCRIPT_LINES.length * 2);
    for (const part of scriptArgs) {
      assert.ok(!part.includes("pwned"));
      assert.ok(!part.includes("+15555550199"));
    }
    // The message arrives intact as item 2 of argv after "--".
    assert.equal(args[sep + 1], "+15555550100");
    assert.equal(args[sep + 2], trickyMessage);
  });

  test("fails cleanly when phoneNumber is missing or invalid in config", () => {
    const noPhone = writeTempConfig({ phoneNumber: undefined });
    const badPhone = writeTempConfig({ phoneNumber: 'not-a-number"; quit' });
    const shortPhone = writeTempConfig({ phoneNumber: "12345" });

    assert.throws(() => createMessenger({ configFile: noPhone }), /No phoneNumber is set/);
    assert.throws(() => createMessenger({ configFile: badPhone }), /valid phone number/);
    assert.throws(() => createMessenger({ configFile: shortPhone }), /valid phone number|7 and 15 digits/);
  });

  test("refuses empty messages without invoking osascript", async () => {
    const configFile = writeTempConfig({ phoneNumber: "+15555550100" });
    let called = false;
    const fakeRun: RunCommand = async () => {
      called = true;
      return { stdout: "", stderr: "", exitCode: 0 };
    };

    const messenger = createMessenger({ configFile, run: fakeRun });
    await assert.rejects(() => messenger.send("   \n\t  "), /empty text message/);
    assert.equal(called, false);
  });

  test("throws a clear error on osascript failure and redacts the phone number", async () => {
    const configFile = writeTempConfig({ phoneNumber: "+15555550100" });
    const fakeRun: RunCommand = async () => ({
      stdout: "",
      stderr: 'execution error: Messages got an error: Can\'t get participant "+15555550100" (15555550100). (-1728)',
      exitCode: 1,
    });

    const messenger = createMessenger({ configFile, run: fakeRun });
    await assert.rejects(
      () => messenger.send("practice-shop: rolled back."),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /Could not send iMessage \(exit 1\)/);
        assert.ok(!error.message.includes("5555550100"), "phone number must not leak in errors");
        assert.match(error.message, /\[redacted\]/);
        return true;
      },
    );
  });
});

describe("runOsascriptCommand", () => {
  // Exercises the process runner using Node itself, never touching Messages.app.
  test("captures stdout, stderr, and exit codes without a shell", async () => {
    const ok = await runOsascriptCommand(process.execPath, ["-e", 'process.stdout.write("hi")']);
    assert.equal(ok.exitCode, 0);
    assert.equal(ok.stdout, "hi");

    const fail = await runOsascriptCommand(process.execPath, [
      "-e",
      'process.stderr.write("oops"); process.exit(2)',
    ]);
    assert.equal(fail.exitCode, 2);
    assert.equal(fail.stderr, "oops");
  });

  test("enforces the command timeout", async () => {
    await assert.rejects(
      () => runOsascriptCommand(process.execPath, ["-e", "setTimeout(() => {}, 10_000)"], { timeoutMs: 80 }),
      /timed out/,
    );
  });
});
