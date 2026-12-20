# askable-monitor

Polls Askable's GraphQL API directly for new opportunities and pushes an alert
via [ntfy.sh](https://ntfy.sh) when one appears. No browser automation for the
polling itself — auth is a Kinde OAuth refresh token captured once from
DevTools, then refreshed programmatically every run (see "Auth" below).

Separate from the more complete `askable-alert` project (Playwright-based
dashboard scraper, used because Askable login there is Apple Sign-In only).
This is a lighter-weight standalone alternative that talks to the GraphQL API
directly.

## Setup

```bash
cp .env.example .env
# fill in .env, then export the vars (or use a tool like `direnv`)
node check-askable.js
```

Run on a schedule (cron, GitHub Actions, etc.) — see the script header for
required env vars.

## Auth

Askable's auth (`auth.askable.com`) is Kinde-issued OAuth. The access token
(JWT) used against the GraphQL API is short-lived (hours, not days), but the
`refresh_token` cookie set alongside it is long-lived. `check-askable.js`
exchanges the refresh token for a fresh access token at the start of every
run via `POST https://auth.askable.com/oauth2/token`.

Kinde **rotates the refresh token on every use** — the response always
contains a new `refresh_token` different from the one sent. The script
persists this immediately, via `gh secret set` authenticated with a separate
`GH_SECRETS_PAT` (fine-grained PAT, this repo only, "Secrets: Read and
write"), *before* doing anything else. If that write-back ever fails, the
old refresh token is already burned — recovery is a fresh browser login and
manually updating the `ASKABLE_REFRESH_TOKEN` secret (the script fires a
high-priority ntfy alert if this happens, so it won't fail silently).

To bootstrap or re-bootstrap the refresh token from scratch: log in to
Askable in a browser, open DevTools → Application → Cookies on
`auth.askable.com`, and copy the `refresh_token` cookie value into the
`ASKABLE_REFRESH_TOKEN` secret.

## Notes on the GraphQL schema

Introspection is disabled on `https://graphql.askable.com/graphql`, so the
query field paths in `check-askable.js` were reverse-engineered by probing
the live API with deliberately invalid/valid field names and reading the
`Cannot query field "X" on type "Y"` errors (verified 2026-08-18).

Some fields exist but return `"Unauthorized"` for participant-scoped tokens
— e.g. `information.title` and `information.body` are real fields but not
readable here. `name` is the closest available title-equivalent, and there
is no accessible description field on this query for a participant token.

`search._user_id` must match the `askable_user_id` claim inside your own
JWT (decode it to check) — passing any other value makes the whole query
return `Unauthorized`, not just filter oddly.

`type` is a bare numeric code with no accessible label field. The mapping in
`OPPORTUNITY_TYPE_LABELS` (check-askable.js) was confirmed by hand against
the Askable app's own display for live opportunities on 2026-09-02:
`2` = Interview, `4` = Multi date task, `5` = AI Interview, `6` = Survey,
`7` = Recurring survey. Codes `1` and `3` have never been observed and have
no confirmed label — an unrecognized code falls back to `Type N`.

## Failure alerts

- Any error alerts after 3 failed runs in a row (about 10-15 minutes), so
  one-off blips stay quiet.
- A rejected or unsaved refresh token alerts on the first failure, because it
  needs a manual fix.
- Each outage alerts once, followed by one message when checks recover.

The count is kept per user in `failure-state.json`, committed by the workflow
alongside the seen-opportunities files. The rules are in `failure-alerts.js`;
run `npm test` to check them.

## Alert filtering: freshness gate

Askable periodically re-surfaces long-since-approved opportunities in the
list query for a few minutes at a time ("reissues"). They fired ntfy alerts
but were gone — or never rendered — by the time the app was opened. A
freshness gate suppresses them, and new opportunities alert on first
sighting (a two-poll confirmation delay was removed on 2026-10-06: its ~5 min
of latency let short, cheap surveys fill before the alert went out).

- **Freshness gate.** An opportunity whose `approved_date` (or, absent
  that, the creation time in its Mongo ObjectId) is older than
  `FRESHNESS_WINDOW_MS` (4 days) is never alerted on.
  Observed reissues were 6-7 days past approval; genuine new opportunities
  were under a day. Suppressed reissues are logged (`suppressed stale
  reissue …`) rather than silently dropped.

An opportunity that genuinely disappears for a full poll and later returns
re-enters as a first sighting, so real reopenings (e.g. an AI interview
freeing a slot) still alert — subject to the freshness gate. Run with
`LIST_ONLY=true` to see each live opportunity's state
(`live-last-poll` / `awaiting-confirm` / `NEW-THIS-POLL`) and
`fresh`/`STALE` age.
