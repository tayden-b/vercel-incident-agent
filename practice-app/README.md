# Practice shop

A small pretend shop for the agent to look after. It has a front page, product pages, `/api/search`, `/api/checkout` and `/api/health`. No database, no accounts, no real money.

## Run it on this Mac

```sh
npm ci
npm run payments   # the pretend payment service, in one terminal
npm run dev        # the shop, in another
```

## Break it

```sh
npm run break <name>   # build, env, slow-leak, payments-down or coincidence
npm run unbreak
npm run try-breaks     # every mistake in turn, with proof. Takes a few minutes.
npm run check
```

`ANSWERS.md` says what each mistake should lead to.

## A live run

The investigator gets its own copy of the project's repo, so the shop it looks after must not hold the answers. Make a clean copy, turn it into its own Git repo, and deploy that:

```sh
npm run copy-shop ~/practice-shop   # only files Git tracks, so no local settings
npm run break env ~/practice-shop   # changes the copy; commit and deploy it
npm run unbreak
```

The payment service in `payments-service/` is a separate Vercel project, standing in for another company. Deploy it once, then set the shop's `PAYMENTS_URL` to its `/api/charge` address. For `payments-down`, break and redeploy only the payment service.

Search only gets slow, and checkout only fails, when someone uses them. Send some requests after deploying a mistake; `slow-leak` takes a few hundred searches to show.
