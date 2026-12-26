# The public site

Replays of incidents from the practice shop, one step at a time, and one live investigation a visitor can try. It hasn't been deployed, and the live part has only been tried with a fake model.

**Don't deploy it, or put a key into Vercel, until the owner says so.**

## Replays

The ones in `lib/replays.json` are examples written by hand, and the site says so. To show real runs, on the Mac that has them:

```sh
node site/scripts/export-replays.ts <practice project> <incident-id>...
```

It takes out project names, addresses, emails, phone numbers, folders, ids and things that look like keys. That can't catch everything, so read the file before you deploy. This repo is public: don't commit real runs. Deploy from your copy, then `git checkout site/lib/replays.json`.

## Live investigation

A visitor picks one of five problems. A model gets invented logs and the practice shop's code with that mistake made, and says what's wrong. Nothing a visitor types reaches it, and it can't change anything. It's a single question to a model, not the Claude session the agent uses, and nothing scores it.

It's **off** unless all of these are set in the Vercel project:

| Setting | What it is |
| --- | --- |
| `OPENROUTER_API_KEY` | A key just for this site, **with a credit limit set on it at OpenRouter** |
| `LIVE_MODEL` | An OpenRouter model that supports structured outputs |
| `LIVE_CAP_USD` | The most to spend in a calendar month |
| `LIVE_INPUT_USD_PER_MTOK`, `LIVE_OUTPUT_USD_PER_MTOK` | The most to pay per million tokens |
| `KV_REST_API_URL`, `KV_REST_API_TOKEN` | Set by adding Upstash Redis from the Storage tab |

The cap: before each try, the most it could cost is added to a count in the database. If that would pass the cap, the model isn't asked and the visitor gets the replays. Afterwards the count is corrected to the real cost. Providers that charge more than your prices aren't used. Each visitor gets three tries an hour. The key's own credit limit is the backstop if this code or the database is wrong, so set it.

## Set it up

Only once the owner says so. From this folder: `vercel link` to a new project, then `vercel deploy --prod`. That gives replays only. Add the settings above to turn the live part on.

After changing the practice shop, run `node site/scripts/build-scenarios.ts`. A test fails until you do.
