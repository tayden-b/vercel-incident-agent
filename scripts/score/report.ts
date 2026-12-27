// Turns the saved results into the table and the list of misses for the README.
import type { Result } from "./run.ts";

export type Scores = {
  investigator: "claude" | "rehearsal";
  model?: string;
  results: Result[];
};

export function report(scores: Scores): string {
  if (scores.investigator !== "claude") {
    return "This was a rehearsal with a stand-in investigator, so there are no numbers to publish.";
  }
  const { results } = scores;
  if (results.length === 0) return "There are no results yet.";

  const names = [...new Set(results.map((r) => r.mistake))];
  const rows = names.map((name) => {
    const runs = results.filter((r) => r.mistake === name);
    const of = (count: number) => `${count} of ${runs.length}`;
    const times = runs.map((r) => r.seconds).sort((a, b) => a - b);
    const middle = (times[Math.floor((times.length - 1) / 2)]! + times[Math.floor(times.length / 2)]!) / 2;
    return `| \`${name}\` | ${of(runs.filter((r) => r.causeRight).length)} | ${of(runs.filter((r) => r.right).length)} `
      + `| ${of(runs.filter((r) => r.needlessRollback).length)} | ${duration(middle)} | ${duration(times.at(-1)!)} |`;
  });

  const misses = results
    .filter((r) => !r.right || !r.causeRight || r.needlessRollback)
    .map((r) => {
      const wrong = [
        !r.causeRight && "wrong cause",
        !r.right && "wrong result",
        r.needlessRollback && "needless rollback",
      ].filter(Boolean).join(", ");
      const found = r.cause ? `It said: ${oneLine(r.cause)}` : "It found no cause.";
      return `- \`${r.mistake}\` (${wrong}; ended as ${r.endedAs.replaceAll("_", " ")}). ${found}`;
    });

  const unread = results.filter((r) => !r.readByPerson).length;
  const day = results[0]!.at.slice(0, 10);
  return [
    `Measured from ${day}${scores.model ? ` with ${scores.model}` : ""}, on a copy of the practice shop running on one Mac. `
      + "Times leave out Vercel's deploys and the wait of up to two minutes before it looks.",
    "",
    "| Mistake | Right cause | Right result | Needless rollback | Middle time | Longest |",
    "| --- | --- | --- | --- | --- | --- |",
    ...rows,
    "",
    misses.length ? `Misses:\n\n${misses.join("\n")}` : "No misses.",
    ...(unread ? ["", `**Not ready to publish:** ${unread} of ${results.length} causes were only matched by keyword. `
      + "Read each one, correct `causeRight`, and set `readByPerson` to true."] : []),
  ].join("\n");
}

// What the investigator wrote isn't ours, so keep it to one short, plain line.
function oneLine(text: string): string {
  const clean = text.replace(/[\s|`<>[\]]+/g, " ").trim();
  return clean.length > 200 ? `${clean.slice(0, 199)}…` : clean;
}

function duration(seconds: number): string {
  const whole = Math.round(seconds);
  return whole < 60 ? `${whole}s` : `${Math.floor(whole / 60)}m ${whole % 60}s`;
}
