# incident-agent

An agent that looks after your own Vercel projects from an always-on Mac. When something breaks it works out why, fixes it on a preview link, texts you what happened, and ships the fix once you approve.

**It's being rebuilt and doesn't work on real projects yet.** So far there is the loop and its rules, tested against fakes. Reading Vercel, investigating, shipping and texting are still to come. See [the plan](docs/PLAN.md).

## How it works

1. **Watch** each listed project for a failed deployment, new error logs or a page that doesn't load.
2. **Decide if it's new.** Repeats join the incident that's already open.
3. **Limit the damage.** A new deployment that's broken is rolled back, if the one before it was healthy.
4. **Investigate and fix.** Claude works out the cause and puts a fix on a branch, or says why it can't.
5. **Check the fix** with the project's own checks and a preview deployment.
6. **Text you** what broke, why, and where to look.
7. **Ship** after you approve, then watch for ten minutes.

Rollbacks are automatic. Every code fix waits for you. It never changes environment variables, databases or billing.

**Don't point it at a real project.** The investigating session runs as your user, so nothing yet stops it from reaching your Vercel login.

## Checking it

You need Node 24.

```sh
./check-all.sh
```

Settings go in `incident.config.json`, which stays off Git. Copy `incident.config.example.json` to start.

## Version 1

The first version investigated made-up incidents on a web page and couldn't change anything. It's kept in the `v1` tag.
