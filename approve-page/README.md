# The approval page

A private page that lists incidents and has Approve and Reject buttons. The Mac asks it for your answers every two minutes. Nothing connects to the Mac.

It has no password of its own. Vercel's login is the lock, so set that up **before** the first deployment.

## Set it up

Run these from this folder.

1. `vercel link`, and make a new project just for this page.
2. In the project's settings, under **Deployment Protection**, turn on **Vercel Authentication** for **All Deployments**. "Standard Protection" leaves the main address open to anyone.
3. Add **Upstash Redis** from the project's Storage tab. It sets `KV_REST_API_URL` and `KV_REST_API_TOKEN` itself. Add no other keys.
4. Back under Deployment Protection, make a **Protection Bypass for Automation** secret. It's how the Mac gets past the login. Keep it in the Keychain; this asks for it, so it isn't left in your shell history:

   ```sh
   security add-generic-password -U -a incident-agent -s incident-agent.APPROVE_PAGE_BYPASS -w
   ```

5. `vercel deploy --prod`.
6. Add the address to `incident.config.json`, then restart the agent:

   ```json
   "approvePage": { "url": "https://your-page.vercel.app" }
   ```

Then open the address on your phone and sign in to Vercel.

Before sending anything, the Mac checks that both that address and the project's main one ask a stranger to sign in. If it can't tell, it doesn't use the page, and says why in its log. For that, leave **Automatically expose System Environment Variables** on, which is the default.

Anyone with the bypass secret can approve a fix, so keep it as private as the Vercel login itself.

## What it sees

For each incident: what broke, the cause, the evidence, the fix in plain words, the preview link and the latest timeline entries. It isn't sent the collected logs, but the evidence and errors can quote lines from them.
