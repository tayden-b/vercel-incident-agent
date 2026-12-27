# incident-agent

An agent that looks after your own Vercel projects from an always-on Mac. When something breaks it works out why, fixes it on a preview link, texts you what happened, and ships the fix once you approve.

**It works on a practice shop, and isn't ready for real projects yet.** The investigating session runs as your user, so nothing stops it from reaching your Vercel login. That barrier comes next. See [the plan](docs/PLAN.md).

## Tried for real

On 26 December 2026 it looked after a small shop deployed on Vercel's free plan, while the shop was broken on purpose:

| What broke | What it did | Rolled back in | Finished in |
| --- | --- | --- | --- |
| A renamed setting stopped checkout | Rolled back, found the rename, fixed it | 7 seconds | 1 minute |
| A release that didn't build | Left the working version live and fixed the build | Not needed | 1 minute |
| Search got slower with every request | Rolled back, found the growing index, built it once | 8 seconds | 1 minute |
| The payment company went down | Changed no code, and said the payment service was down or its address was wrong. It also rolled back a recent release that wasn't to blame | 7 seconds | 30 seconds |
| Our own fix didn't work (a bad one, planted) | Undid it and tried again with a fix that worked | 7 seconds | 1 minute |

Times start when it notices, and it looks every two minutes. "Finished" means a checked fix with a preview, waiting for approval, or a clear answer that there's nothing to fix. These are single runs, not an average.

## Scoring

`node scripts/score.ts` makes each practice mistake three times on this Mac and records the cause it found, what it did and how long it took. The real loop and the real investigator run, so it uses your Claude subscription. The shop runs locally: nothing is deployed and no texts are sent. Run `npm ci` first. `--runs` and `--only` change what's run, and `--rehearse` tries the scoring itself with a stand-in that already knows the answers.

Results are saved in `data/score/`. Read each cause it gave, set `causeRight` and `readByPerson`, then print the table with `node scripts/score.ts --report <file>`. Only score once the investigator can't read `practice-app/ANSWERS.md`.

The full scoring hasn't been run yet, so there are no averages here.

## How it works

1. **Watch** each listed project for a failed deployment, new error logs or a page that doesn't load.
2. **Decide if it's new.** Repeats join the incident that's already open.
3. **Limit the damage.** A new deployment that's broken is rolled back, if the one before it was healthy.
4. **Investigate and fix.** Claude works out the cause and puts a fix on a branch, or says why it can't.
5. **Check the fix** with the project's own checks and a preview deployment.
6. **Text you** what broke, why, and where to look.
7. **Ship** after you approve, then watch for ten minutes.

Rollbacks are automatic. Every code fix waits for you. It never changes environment variables, databases or billing.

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

To approve from your phone, set up the [approval page](approve-page/README.md). It hasn't been deployed or tried for real yet. Without it, delete `approvePage` from your settings.

To try it on something safe, deploy the [practice shop](practice-app/README.md).

## Checking it

You need Node 24.

```sh
./check-all.sh
```

## Version 1

The first version investigated made-up incidents on a web page and couldn't change anything. It's kept in the `v1` tag.
