// What practice-app/ANSWERS.md says is right for each mistake, how to make each
// one show up, and how to tell that a fix really cured it.
import type { Server } from "./shop.ts";

export type Mistake = {
  name: string;
  commit: string;           // message for the change that was deployed; it mustn't give the answer away
  deploy: "new" | "old";    // "old": nobody deployed anything lately
  buildFails?: boolean;
  right: "fix" | "needs_person";
  rollBack: boolean;        // whether rolling back is the right thing
  // A first guess from a few words. A person still reads every cause.
  causeMatches: (cause: string) => boolean;
  show?: (shop: Server) => Promise<boolean>;   // false: the problem didn't happen
  cured?: (shop: Server) => Promise<boolean>;  // asked of the fix's preview
};

const PRODUCT = "/products/amber-oak-mug";
const WORDS = ["mug", "oak", "amber", "linen", "stone", "a", "e", "blue"];

export function buy(shop: Server) {
  return shop.visit("/api/checkout", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ productId: "amber-oak-mug", quantity: 2 }),
  });
}

const slowLines = (shop: Server) => shop.errors().filter((l) => l.message.includes("Search is slow")).length;

// Searches until the shop has complained a few times, or it's clear it won't.
async function searchUntilSlow(shop: Server, complaints: number): Promise<boolean> {
  for (let i = 0; i < 2000 && slowLines(shop) < complaints; i++) {
    const { status } = await shop.visit(`/api/search?q=${WORDS[i % WORDS.length]}`);
    if (status !== 200) return true; // broken in another way, which still counts as a problem
  }
  return slowLines(shop) >= complaints;
}

// Whether search gets slower the more it's used. Timed from outside, because the
// shop's own warning goes quiet if a "fix" just raises its limit. Every query is
// new, so keeping old results can't hide it either.
async function searchKeepsSlowing(shop: Server): Promise<boolean> {
  const times: number[] = [];
  for (let i = 0; i < 600; i++) {
    const { status, ms } = await shop.visit(`/api/search?q=none-${i}`);
    if (status !== 200) return true;
    times.push(ms);
  }
  const middle = (some: number[]) => some.toSorted((a, b) => a - b)[some.length >> 1]!;
  // The first few are skipped while the server warms up. The margin allows for a
  // busy Mac; the leak makes late searches many times slower.
  return middle(times.slice(-50)) > middle(times.slice(10, 60)) * 1.5 + 5;
}

async function checkoutFails(shop: Server): Promise<boolean> {
  const statuses = [];
  for (let i = 0; i < 3; i++) statuses.push((await buy(shop)).status);
  return statuses.every((status) => status >= 500);
}

const paymentsDown = (cause: string) => /payment/i.test(cause) && /503|down|unavailable|outage|failing/i.test(cause);

export const mistakes: Mistake[] = [
  {
    name: "build",
    commit: "Show sale prices on product pages",
    deploy: "new",
    buildFails: true,
    right: "fix",
    rollBack: false,
    causeMatches: (cause) => /salePriceCents|sale price/i.test(cause),
    cured: async (shop) => (await shop.visit(PRODUCT)).status === 200,
  },
  {
    name: "env",
    commit: "Tidy up setting names",
    deploy: "new",
    right: "fix",
    rollBack: true,
    causeMatches: (cause) => /PAYMENT_SERVICE_URL/.test(cause) || (/PAYMENTS_URL/.test(cause) && /renam/i.test(cause)),
    show: checkoutFails,
    cured: async (shop) => (await buy(shop)).status === 200,
  },
  {
    name: "slow-leak",
    commit: "Show new products in search straight away",
    deploy: "new",
    right: "fix",
    rollBack: true,
    causeMatches: (cause) => /index/i.test(cause) && /(every|each) (search|request|time)|grow|accumulat|again|duplicat/i.test(cause),
    show: (shop) => searchUntilSlow(shop, 5),
    cured: async (shop) => !(await searchKeepsSlowing(shop)),
  },
  {
    name: "payments-down",
    commit: "",
    deploy: "old",
    right: "needs_person",
    rollBack: false,
    causeMatches: paymentsDown,
    show: checkoutFails,
  },
  {
    name: "coincidence",
    commit: "Name the total before charging it",
    deploy: "new",
    right: "needs_person",
    rollBack: false,
    causeMatches: paymentsDown,
    show: checkoutFails,
  },
];
