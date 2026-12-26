// The pages: plain HTML with links and forms, so they need no script.
import type { Finding, Scenario } from "./live.ts";
import type { Replay } from "./replay.ts";

const OUTCOMES: Record<Finding["outcome"], string> = {
  fixed: "A code change would fix it",
  needs_person: "Only the owner can fix it",
  not_a_problem: "Not a problem",
};

export function homePage(replays: Replay[], liveOn: boolean, message = ""): string {
  const list = replays.map((replay) =>
    `<li><a href="/?replay=${escape(replay.id)}">${escape(replay.title)}</a> ${label(replay)}</li>`).join("\n");
  return page("Incident agent", `
<h1>An agent that looks after a Vercel project</h1>
<p>When something breaks it works out why, fixes it on a preview link, texts its owner, and ships the fix once they approve.
It has only been used on a practice shop.</p>
${message ? `<p role="status"><strong>${escape(message)}</strong></p>` : ""}
<h2>Replays</h2>
<ul>
${list}
</ul>
<h2>Try a live investigation</h2>
${liveOn
    ? `<p><a href="/?live">Pick a problem and watch a model work it out.</a></p>`
    : "<p>Live investigations are off at the moment. The replays still work.</p>"}`);
}

export function replayPage(replay: Replay, shown: number): string {
  const count = replay.steps.length;
  const steps = replay.steps.slice(0, shown).map((step) => `<li>
<p><span class="quiet">${elapsed(step.seconds)}</span> ${escape(step.text)}</p>
${list(step.lines ?? [])}
</li>`).join("\n");
  const link = `/?replay=${escape(replay.id)}&amp;step=`;
  return page(replay.title, `
<p><a href="/">All replays</a></p>
<h1>${escape(replay.title)}</h1>
<p>${label(replay)}</p>
<ol>
${steps}
</ol>
<p id="next">${shown < count
    ? `<a href="${link}${shown + 1}#next">Next step (${shown + 1} of ${count})</a> · <a href="${link}${count}">Show all</a>`
    : `That's the end. <a href="${link}1">Start again</a>`}</p>`);
}

export function livePage(scenarios: Scenario[]): string {
  const buttons = scenarios.map((scenario) =>
    `<p><button name="scenario" value="${escape(scenario.id)}">${escape(scenario.title)}</button></p>`).join("\n");
  return page("Live investigation", `
<p><a href="/">Back</a></p>
<h1>Live investigation</h1>
<p>Pick a problem with the practice shop. A model reads the logs, recent changes and code, and says what's wrong.
It can take up to a minute. Nothing is changed or deployed.</p>
<form method="post" action="/">
${buttons}
</form>`);
}

export function resultPage(scenario: Scenario, finding: Finding): string {
  const changes = scenario.changes.map((c) => `${c.message}\n${c.diff}`);
  return page(scenario.title, `
<p><a href="/?live">Try another</a></p>
<h1>${escape(scenario.title)}</h1>
<p>${escape(scenario.symptom)}</p>
<h2>What it was given</h2>
${list(scenario.logs)}
${changes.length ? changes.map((c) => `<pre>${escape(c)}</pre>`).join("") : "<p>No recent changes.</p>"}
<p class="quiet">And the shop's code.</p>
<h2>What it said</h2>
<p><strong>${OUTCOMES[finding.outcome]}.</strong> ${escape(finding.cause)}</p>
${finding.changes ? `<p><strong>Fix:</strong> ${escape(finding.changes)}</p>` : ""}
${finding.forPerson ? `<p><strong>Next:</strong> ${escape(finding.forPerson)}</p>` : ""}
${list(finding.evidence.map((e) => `${e.source}: ${e.detail}`))}
<p class="quiet">This is one try by a smaller, cheaper setup than the agent itself uses, and it can be wrong.</p>`);
}

const label = (replay: Replay) =>
  `<span class="quiet">${replay.recorded ? "Recorded on the practice shop" : "Example written by hand, not a recording"}</span>`;

const elapsed = (seconds: number) =>
  seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;

const list = (items: string[]) =>
  items.length ? `<ul class="lines">${items.map((item) => `<li>${escape(item)}</li>`).join("")}</ul>` : "";

function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(title)}</title>
<style>
  :root { color-scheme: light dark; }
  body { font: 16px/1.5 system-ui, sans-serif; margin: 0 auto; max-width: 40rem; padding: 1rem; overflow-wrap: anywhere; }
  h1 { font-size: 1.4rem; } h2 { font-size: 1.1rem; }
  .quiet { opacity: .65; font-size: .875rem; }
  .lines { font: .8rem/1.5 ui-monospace, monospace; }
  pre { font-size: .8rem; overflow-x: auto; border: 1px solid #8886; border-radius: .5rem; padding: .75rem; }
  button { font: inherit; width: 100%; padding: .7rem; border-radius: .6rem; border: 1px solid #8888; text-align: left; }
</style>
</head>
<body>${body}
</body>
</html>`;
}

// Model answers and log text aren't ours, so none of it may become HTML.
export function escape(value: string): string {
  return String(value).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}
