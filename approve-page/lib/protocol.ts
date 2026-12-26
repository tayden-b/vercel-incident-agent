// What the Mac and the page say to each other. The Mac always asks; nothing
// connects to the Mac.

export type Answer = "approve" | "reject";

export type PageIncident = {
  id: string; project: string; state: string; openedAt: string;
  attempts: number;            // an answer is about one attempt's fix
  summary: string;
  cause?: string; changes?: string; forPerson?: string; previewUrl?: string;
  evidence: string[];
  notes: string[];             // the latest timeline entries
  answered?: Answer;           // the Mac already has an answer
};

export type SyncRequest = { dryRun: boolean; incidents: PageIncident[] };

export type GivenAnswer = { id: string; attempt: number; answer: Answer; at: string };

// Asked for first, so the Mac can check that address is private before it sends anything.
export type PageInfo = { productionHost?: string };

export type SyncReply = { answers: GivenAnswer[] };
