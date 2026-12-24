// A fake of everything that touches the outside world. Each one records what it
// was asked to do, so tests can see what would have happened.
import type { RunChecks, Watch } from "./loop.ts";
import type {
  Deployment, Diagnosis, Incident, Investigator, LogLine, Messenger, PageCheck, Project, Signal, Vercel,
} from "./types.ts";

export class Clock {
  time = new Date("2026-01-01T12:00:00.000Z");
  now = (): Date => new Date(this.time);
  pass(minutes: number): void {
    this.time = new Date(this.time.getTime() + minutes * 60_000);
  }
  ago(minutes: number): string {
    return new Date(this.time.getTime() - minutes * 60_000).toISOString();
  }
}

export const fakeProject: Project = {
  name: "shop",
  path: "/nowhere",
  vercelProject: "shop",
  url: "https://shop.example",
  pages: ["/", "/api/health"],
  checks: ["npm run check"],
};

export function fakeDeployment(id: string, createdAt: string, extra: Partial<Deployment> = {}): Deployment {
  return { id, url: `https://${id}.example`, state: "ready", target: "production", createdAt, live: false, ...extra };
}

export class FakeVercel implements Vercel {
  list: Deployment[] = [];          // newest first
  calls: string[] = [];             // only the calls that change something
  previewState: Deployment["state"] = "ready";
  shipState: Deployment["state"] = "ready";
  goesLive = true;                   // false: a shipped build is ready but waits to be promoted
  failOn?: "preview" | "ship" | "rollBack";
  #count = 0;
  #clock: Clock;

  constructor(clock: Clock) {
    this.#clock = clock;
  }

  async deployments(): Promise<Deployment[]> {
    return structuredClone(this.list);
  }
  async buildLogs(): Promise<LogLine[]> {
    return [];
  }
  async errorLogs(): Promise<LogLine[]> {
    return [];
  }
  async preview(_p: Project, branch: string): Promise<Deployment> {
    this.#change("preview", `preview ${branch}`);
    return this.#new("preview", this.previewState);
  }
  async ship(_p: Project, branch: string): Promise<Deployment> {
    this.#change("ship", `ship ${branch}`);
    const shipped = this.#new("production", this.shipState);
    this.list.unshift(shipped);
    if (shipped.state === "ready" && this.goesLive) this.makeLive(shipped.id);
    return structuredClone(shipped);
  }
  async rollBack(_p: Project, to: string): Promise<Deployment> {
    this.#change("rollBack", `rollBack ${to}`);
    return structuredClone(this.makeLive(to));
  }
  makeLive(id: string): Deployment {
    for (const d of this.list) d.live = d.id === id;
    return this.list.find((d) => d.live)!;
  }

  #change(kind: FakeVercel["failOn"], call: string): void {
    this.calls.push(call);
    if (this.failOn === kind) throw new Error(`Fake ${kind} failure`);
  }
  #new(target: Deployment["target"], state: Deployment["state"]): Deployment {
    return fakeDeployment(`${target}-${++this.#count}`, this.#clock.now().toISOString(), { target, state });
  }
}

export const fixedDiagnosis: Diagnosis = {
  cause: "Checkout reads a setting that was renamed.",
  evidence: [{ source: "logs", detail: "The setting is missing." }],
  outcome: "fixed",
  branch: "fix/setting",
  changes: "Reads the new name.",
};

export class FakeInvestigator implements Investigator {
  calls = 0;
  answers: (Diagnosis | Error)[] = [fixedDiagnosis]; // the last one repeats

  async investigate(_p: Project, _incident: Incident): Promise<Diagnosis> {
    const answer = this.answers[Math.min(this.calls++, this.answers.length - 1)]!;
    if (answer instanceof Error) throw answer;
    return structuredClone(answer);
  }
}

export class FakeMessenger implements Messenger {
  sent: string[] = [];
  down = false;
  async send(text: string): Promise<void> {
    if (this.down) throw new Error("Fake messaging is down");
    this.sent.push(text);
  }
}

export class FakePageCheck implements PageCheck {
  broken: string[] = []; // addresses containing any of these fail
  loaded: string[] = [];
  async load(url: string): Promise<{ ok: boolean; status: number; detail: string }> {
    this.loaded.push(url);
    const ok = !this.broken.some((part) => url.includes(part));
    return { ok, status: ok ? 200 : 500, detail: ok ? "loaded" : "server error" };
  }
}

export class FakeWatch {
  signals: Signal[] = []; // what's wrong right now
  down = false;
  watch: Watch = async () => {
    if (this.down) throw new Error("Fake watch is down");
    return structuredClone(this.signals);
  };
}

export class FakeChecks {
  calls: string[] = [];
  results: boolean[] = [true]; // the last one repeats
  run: RunChecks = async (_p, branch) => {
    const ok = this.results[Math.min(this.calls.length, this.results.length - 1)]!;
    this.calls.push(branch);
    return { ok, detail: ok ? "all checks passed" : "a test failed" };
  };
}
