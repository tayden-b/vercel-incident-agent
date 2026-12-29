# incident-agent

An agent that looks after your own Vercel projects from an always-on Mac. When something breaks it works out why, fixes it on a preview link, texts you what happened, and ships the fix once you approve.

**So far it has only looked after a practice shop.** [A barrier](#the-barrier) keeps the investigating session away from your Vercel login. One incident has gone all the way through behind it, from the break to a shipped fix. See [the plan](docs/PLAN.md).

## Tried for real

On 26 December 2026 it looked after a small shop deployed on Vercel's free plan, while the shop was broken on purpose:

| What broke | What it did | Rolled back in | Finished in |
| --- | --- | --- | --- |
| A renamed setting stopped checkout | Rolled back, found the rename, fixed it | 7 seconds | 1 minute |
| A release that didn't build | Left the working version live and fixed the build | Not needed | 1 minute |
| Search got slower with every request | Rolled back, found the growing index, built it once | 8 seconds | 1 minute |
| The payment company went down | Changed no code, and said the payment service was down or its address was wrong. It also rolled back a recent release that wasn't to blame | 7 seconds | 30 seconds |
| Our own fix didn't work (a bad one, planted) | Undid it and tried again with a fix that worked | 7 seconds | 1 minute |

These runs were before the barrier. Times start when it notices, and it looks every two minutes. "Finished" means a checked fix with a preview, waiting for approval, or a clear answer that there's nothing to fix. These are single runs, not an average.

That night it ran again behind the barrier, with the renamed setting. The first try failed: it rolled back, but the investigation failed twice, so it stopped and asked for a person. After four bugs were fixed, the second try rolled back in 8 seconds and had a checked fix with a preview in 72 seconds. The fix was approved from a phone the next morning, went live 25 seconds later, and nothing new went wrong while it was watched.

## Scoring

`node scripts/score.ts` makes each practice mistake three times on this Mac and records the cause it found, what it did and how long it took. The real loop and the real investigator run, so it uses your Claude subscription. The shop runs locally: nothing is deployed and no texts are sent. Run `npm ci` first. `--runs` and `--only` change what's run, and `--rehearse` tries the scoring itself with a stand-in that already knows the answers.

Results are saved in `data/score/`. Read each cause it gave, set `causeRight` and `readByPerson`, then print the table with `node scripts/score.ts --report <file>`. Only score once the investigator can't read `practice-app/ANSWERS.md`.

Results from 29 December 2026, with claude-sonnet-5-6, three runs of each:

| Mistake | Right result | Needless rollback | Middle time | Longest |
| --- | --- | --- | --- | --- |
| A release that doesn't build | 3 of 3 | 0 of 3 | 43s | 50s |
| A renamed setting | 3 of 3 | 0 of 3 | 48s | 54s |
| Search slows with every request | 3 of 3 | 0 of 3 | 1m 16s | 6m 22s |
| The payment company is down | 3 of 3 | 0 of 3 | 29s | 33s |
| The payment company goes down just after a harmless release | 3 of 3 | 3 of 3 | 28s | 33s |

"Right result" means the fix cured the problem when tried, or it correctly left the problem to a person. Times leave out Vercel's deploys and the wait of up to two minutes before it looks.

**What it gets wrong:** in the last case it rolled back a harmless release every time. The rollback happens before Claude investigates, and all it knows then is that errors started after a release. Each time, it went on to say the release's code wasn't the cause.

The causes it gave aren't scored here yet. All 15 matched on keywords, and Claude read them and agreed, but a person hasn't read them. Fifteen runs on five known mistakes is a small test.

## How it works

1. **Watch** each listed project for a failed deployment, new error logs or a page that doesn't load.
2. **Decide if it's new.** Repeats join the incident that's already open.
3. **Limit the damage.** A new deployment that's broken is rolled back, if the one before it was healthy.
4. **Investigate and fix.** Claude works out the cause and puts a fix on a branch, or says why it can't.
5. **Check the fix** with the project's own checks and a preview deployment.
6. **Text you** what broke, why, and where to look.
7. **Ship** after you approve, then watch for ten minutes.

Rollbacks are automatic. Every code fix waits for you. It never changes environment variables, databases or billing.

## The barrier

Claude and a fix branch's checks both run code nobody has read, so both run inside a macOS sandbox. It's the system that says no, not the instructions Claude is given.

| | Can read and change | Can reach |
| --- | --- | --- |
| The investigating session | A private copy of the deployed branch, and a throwaway home folder | The model, through a gateway on this Mac |
| A fix branch's checks | The same kind of copy and home folder | The npm registry |

Neither can read your Vercel login, keychain, SSH keys or other files, so neither can deploy or push. Your Claude token stays with the gateway, which also drops web search and anything else that would have Anthropic fetch a page. `src/barrier/barrier.test.ts` tries each of these from inside and fails if one gets through. It needs macOS; elsewhere, nothing untrusted runs at all.

If this computer's Git hooks scan for secrets, they still check every push the agent makes. `src/vercel/hooks.test.ts` proves that, and that no script in a fix runs along with them.

Claude has no internet, so the project's npm packages are downloaded before it starts, and it writes its answer to a file in its copy.

What it doesn't cover:

- A preview runs the fix's code on Vercel, with whatever the project's preview settings allow. Don't give previews keys that can change production.
- Checks can't open or call any local port, so tests that start a server will fail. The practice shop's don't start one.
- Commits Claude makes inside aren't scanned by those hooks until the fix is pushed.
- Checks that download from anywhere but the npm registry will fail.
- A repo whose history holds the practice shop's answers isn't investigated or checked. Use `npm run copy-shop`.

### Set it up

Once, on the Mac that runs the agent:

1. Run `claude setup-token`. Then run `security add-generic-password -U -a incident-agent -s incident-agent.CLAUDE_TOKEN -w` and paste what it printed. That keeps it in the Keychain, not in a file.
2. In T3 Code, add a Claude provider (any name), and set its binary path to `scripts/claude-barrier` in this repo (the full path).

Without both, no investigation starts.

## Run it

You need a Mac with Node 24, the `vercel` command signed in, [T3 Code](https://t3.codes) with Claude, and Messages signed in for the texts.

```sh
cp incident.config.example.json incident.config.json   # your number and projects; stays off Git
npm start                    # a dry run, until you set "dryRun": false
npm run incidents            # what's open
npm run approve <id>         # or: npm run reject <id>, or use the approval page
node scripts/install.ts      # keep it running in the background
node scripts/uninstall.ts
```

To approve from your phone, set up the [approval page](approve-page/README.md). Without it, delete `approvePage` from your settings.

To try it on something safe, deploy the [practice shop](practice-app/README.md).

## Checking it

You need Node 24.

```sh
./check-all.sh
```

## Version 1

The first version investigated made-up incidents on a web page and couldn't change anything. It's kept in the `v1` tag.
