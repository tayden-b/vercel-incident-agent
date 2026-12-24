export type Project = {
  name: string;
  path: string;            // the repo on this Mac
  root?: string;           // folder inside the repo, if the app isn't at the top
  vercelProject: string;
  url: string;             // production address
  pages: string[];         // pages that should load, e.g. ["/", "/api/health"]
  checks: string[];        // commands that must pass, e.g. ["npm run check"]
};

export type Deployment = {
  id: string; url: string; state: "building" | "ready" | "failed";
  target: "production" | "preview"; createdAt: string; commit?: string; message?: string;
  live: boolean;           // visitors are getting this one now; built isn't the same as live
};

export type LogLine = { at: string; level: "info" | "warning" | "error"; message: string; path?: string; status?: number; deploymentId: string };

export type Signal = {
  project: string;
  kind: "deploy_failed" | "errors" | "page_down";
  key: string;             // the same problem always gives the same key
  summary: string;
  deploymentId?: string;
  seenAt: string;
  logs: LogLine[];
};

export type Diagnosis = {
  cause: string;           // one or two plain sentences
  evidence: { source: string; detail: string }[];
  outcome: "fixed" | "needs_person" | "not_a_problem";
  branch?: string;         // when fixed
  changes?: string;        // what the fix does, in plain words
  forPerson?: string;      // what to do, when needs_person
};

export type Incident = {
  id: string; project: string; signal: Signal; openedAt: string;
  state: "open" | "investigating" | "waiting_for_approval" | "shipping" | "watching" | "resolved" | "needs_person" | "rejected";
  rolledBackTo?: string; diagnosis?: Diagnosis; previewUrl?: string; attempts: number;
  timeline: { at: string; text: string }[];
};

// Everything that touches the outside world. Each has a real version and a fake.
export interface Vercel {
  deployments(p: Project): Promise<Deployment[]>;               // newest first
  buildLogs(p: Project, deploymentId: string): Promise<LogLine[]>;
  errorLogs(p: Project, since: Date): Promise<LogLine[]>;
  preview(p: Project, branch: string): Promise<Deployment>;
  ship(p: Project, branch: string): Promise<Deployment>;        // may return before it's live
  rollBack(p: Project, to: string): Promise<Deployment>;        // to: the deployment id src/rules.ts gave
}
export interface Investigator { investigate(p: Project, incident: Incident): Promise<Diagnosis> }
export interface Messenger { send(text: string): Promise<void> }
export interface PageCheck { load(url: string): Promise<{ ok: boolean; status: number; detail: string }> }
