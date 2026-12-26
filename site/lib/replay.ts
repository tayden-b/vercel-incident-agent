// One incident, told one step at a time.
import saved from "./replays.json" with { type: "json" };

export type Step = {
  seconds: number;       // since the problem was noticed
  text: string;
  lines?: string[];      // log lines or evidence that go with the step
};

export type Replay = {
  id: string;
  title: string;
  recorded: boolean;     // false: written by hand as an example, not a real run
  steps: Step[];
};

export const replays: Replay[] = saved;
