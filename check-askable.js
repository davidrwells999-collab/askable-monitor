// check-askable.js
// Polls Askable's GraphQL API for new opportunities and pushes alerts via ntfy.sh
// Run on a schedule (see .github/workflows/check-askable.yml)
//
// Multi-user: each entry in USERS is an independent Askable account with its own
// refresh token, user id, ntfy topic, and seen-opportunities file. Opportunities
// are scoped server-side to `_user_id` (must match that account's own JWT claim)
// plus a location radius, so every account genuinely gets a different list.
// A user whose env vars are absent is skipped, so a new account can be added to
// the array before its secrets exist without breaking the others.

import { readFileSync, writeFileSync, existsSync } from "fs";
import { execFileSync } from "child_process";
import {
  ActionRequiredError,
  loadFailureState,
  recordFailure,
  recordSuccess,
  saveFailureState,
} from "./failure-alerts.js";

const FAILURE_STATE_FILE = "failure-state.json";

// Public SPA client id (visible in every issued JWT's `azp` claim) — not a secret.
const KINDE_CLIENT_ID = "182a37880de0443b8748b4af3a6d2f0f";

const GH_SECRETS_PAT = process.env.GH_SECRETS_PAT;

const USERS = [
  {
    name: "dave",
    refreshToken: process.env.ASKABLE_REFRESH_TOKEN,
    refreshSecretName: "ASKABLE_REFRESH_TOKEN",
    userId: process.env.ASKABLE_USER_ID,
    ntfyTopic: process.env.NTFY_TOPIC,
    seenFile: "seen-opportunities.json",
  },
  {
    name: "rachel",
    refreshToken: process.env.ASKABLE_REFRESH_TOKEN_RACHEL,
    refreshSecretName: "ASKABLE_REFRESH_TOKEN_RACHEL",
    userId: process.env.ASKABLE_USER_ID_RACHEL,
    ntfyTopic: process.env.NTFY_TOPIC_RACHEL,
    seenFile: "seen-opportunities.rachel.json",
  },
];

if (!GH_SECRETS_PAT) {
  console.error("Missing required env var: GH_SECRETS_PAT");
  process.exit(1);
}

// Askable only accepts the participant app's own query shape. Since 2026-12-17
// any other selection (a trimmed field list, even `{ _id }` alone) is rejected
// with "This operation is not allowed" (code 400, HTTP 200), which failed every
// poll for ~2.5 days. This is the exact document my.askable.com sends, copied
// from the browser's Network tab on 2026-12-19. Don't add, remove or rename
// fields: if Askable changes the app's query, recapture it from the Network
// tab (operationName "Opportunities" on the home screen) and paste it here.
const QUERY = `query Opportunities($search: OpportunitySearchInput!) {
  opportunitiesListSearch(search: $search) {
    _id type status approved_date strongMatch
    bookingSessions: session { _id start __typename }
    booking_window { start end __typename }
    submissions(viewer: true) { _id status __typename }
    config { ...BookingDetailsConfig location { city __typename } __typename }
    participantStudySettings { _id hidden __typename }
    __typename
  }
}
fragment BookingDetailsConfig on BookingConfig {
  experiments { zero_dollar_incentive __typename }
  recruitment { byo byo_type __typename }
  is_onboarding_task
  online_task { type links { url _id name __typename } required_device required_features __typename }
  options { review_submission __typename }
  additional_participant_instructions { enabled content __typename }
  longitudinal_study { participant_workload { frequency measure time __typename } period { time frequency __typename } __typename }
  information { short_description brief_summary special_instructions __typename }
  configBookingSession: session { duration __typename }
  incentive { value currency_code currency_symbol __typename }
  in_context { location_type __typename }
  remote { askable_live __typename }
  unmoderated { recording_options { camera microphone screen __typename } __typename }
  location { city __typename }
  criteria { meta_identity_locales { value locale __typename } __typename }
  __typename
}`;

function opportunityTitle(opp) {
  return opp.config?.information?.short_description?.trim() || null;
}

// Kinde rotates the refresh token on every use (confirmed via Network tab
// 2026-08-27: response includes a new `refresh_token` differing from the one
// sent). The new value is persisted to the GH secret *before* anything else
// happens, so a crash later in the run never strands an unrecoverable session
// — worst case is a wasted refresh, not a broken token chain.
async function refreshAccessToken(user) {
  const res = await fetch("https://auth.askable.com/oauth2/token", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Cookie: `refresh_token=${user.refreshToken}`,
    },
    body: `grant_type=refresh_token&client_id=${KINDE_CLIENT_ID}`,
  });

  if (!res.ok) {
    const detail = `Refresh failed: ${res.status} ${await res.text()}`;
    // Only these mean the token itself was rejected. Rate limits and 5xx are
    // the auth server's problem and don't need a fresh login.
    if ([400, 401, 403].includes(res.status)) {
      throw new ActionRequiredError(
        "Askable refresh token expired",
        "The refresh token was rejected — it's likely expired or was revoked. Do a fresh browser login and update the refresh-token secret by hand.",
        detail
      );
    }
    throw new Error(detail);
  }

  const json = await res.json();
  return { accessToken: json.access_token, refreshToken: json.refresh_token };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// gh secret set against the GitHub Secrets API has twice (2026-09-15,
// 2026-09-16) reported a false-negative HTTP 500 while the write actually
// applied server-side — confirmed both times because the *next* poll refreshed
// cleanly using the token this call supposedly failed to save. A retry is safe
// even when the prior attempt truly did apply: re-setting a secret to the same
// value is idempotent. Only treat it as a real, unrecoverable failure — and
// alert on it — once every attempt has failed.
const SECRET_SAVE_RETRY_ATTEMPTS = 3;

async function saveRefreshToken(user, newRefreshToken) {
  let lastErr;
  for (let attempt = 1; attempt <= SECRET_SAVE_RETRY_ATTEMPTS; attempt++) {
    try {
      execFileSync("gh", ["secret", "set", user.refreshSecretName, "--body", newRefreshToken], {
        env: { ...process.env, GH_TOKEN: GH_SECRETS_PAT },
        stdio: ["ignore", "ignore", "pipe"],
      });
      return;
    } catch (err) {
      lastErr = err;
      if (attempt < SECRET_SAVE_RETRY_ATTEMPTS) {
        console.log(`[${user.name}] gh secret set ${user.refreshSecretName} failed (attempt ${attempt}/${SECRET_SAVE_RETRY_ATTEMPTS}) — retrying in 5s`);
        await sleep(5000);
      }
    }
  }
  throw lastErr;
}

// `type` comes back from the API as a bare numeric code with no accessible
// label field (see schema notes in README). Mapping confirmed by hand against
// the Askable app's own display for live opportunities on 2026-09-02 — codes
// 1 and 3 have never been observed, so their labels are unconfirmed.
const OPPORTUNITY_TYPE_LABELS = {
  2: "Interview",
  4: "Multi date task",
  5: "AI Interview",
  6: "Survey",
  7: "Recurring survey",
};

function opportunityTypeLabel(type) {
  return OPPORTUNITY_TYPE_LABELS[type] || `Type ${type}`;
}

// Freshness gate. Askable periodically re-surfaces long-since-approved
// opportunities in the list query for a few minutes ("reissues") — on
// 2026-09-09 every reissue that reached ntfy was 6-7 days past its
// approved_date and never became visible in the app, while genuine new
// opportunities that day were under 24h old. Any opportunity whose
// approved_date (or, absent that, the creation time encoded in its Mongo
// ObjectId) is older than this window is never alerted on.
const FRESHNESS_WINDOW_MS = 4 * 24 * 60 * 60 * 1000;

function opportunityRefTime(opp) {
  // approved_date is epoch ms; an ObjectId's first 4 bytes are epoch seconds.
  return opp.approved_date || parseInt(opp._id.slice(0, 8), 16) * 1000;
}

function isFresh(opp) {
  return Date.now() - opportunityRefTime(opp) < FRESHNESS_WINDOW_MS;
}

// One opportunities request. Returns { authFail: true, detail } on a 401/403
// (HTTP-level or embedded in a GraphQL error's extensions.code), { opportunities }
// on success, and throws for any other failure. Never notifies — the caller
// decides whether an auth failure is transient or worth an alert.
async function requestOpportunities(user, accessToken) {
  const res = await fetch("https://graphql.askable.com/graphql", {
    method: "POST",
    // Mirrors the participant web app (my.askable.com), whose urql client sends
    // `x-askable-client-platform: web` on every request. Suspected gate behind
    // the 2026-12-17 "This operation is not allowed" (code 400) outage.
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      Accept: "application/json",
      "x-askable-client-platform": "web",
      Origin: "https://my.askable.com",
      Referer: "https://my.askable.com/",
    },
    body: JSON.stringify({
      operationName: "Opportunities",
      query: QUERY,
      variables: {
        search: {
          _user_id: user.userId,
          dateMin: Date.now(),
          locationRadius: 50,
        },
      },
    }),
  });

  if (res.status === 401 || res.status === 403) {
    return { authFail: true, detail: `HTTP ${res.status}` };
  }

  if (!res.ok) {
    throw new Error(`Request failed: ${res.status} ${await res.text()}`);
  }

  const json = await res.json();
  if (json.errors) {
    // Askable's GraphQL API returns HTTP 200 even for auth failures, with the
    // real status embedded in extensions.code (discovered 2026-08-19: a real
    // token expiry silently failed for ~4 hours because only the HTTP-level
    // 401/403 check above was recognised as an auth failure).
    const authFail = json.errors.some((e) => e.extensions?.code === 401 || e.extensions?.code === 403);
    if (authFail) {
      return { authFail: true, detail: `GraphQL ${JSON.stringify(json.errors)}` };
    }
    throw new Error(`GraphQL errors: ${JSON.stringify(json.errors)}`);
  }

  // Studies hidden in the app (participantStudySettings.hidden) are never
  // alerted on or counted as live.
  const all = (json.data.opportunitiesListSearch || []).filter(Boolean);
  return { opportunities: all.filter((o) => !o.participantStudySettings?.hidden) };
}

// A freshly minted access token is occasionally rejected by the GraphQL endpoint
// with a 401/403 (seen 2026-08-29, 2026-08-30, back-to-back on 2026-09-02, and
// three-in-a-row on 2026-09-05), then works on the next 5-min run — most likely
// Kinde->Askable propagation lag or a transient blip. Retry the same token up
// to 5 times, 5s apart, before failing the run. Longer blips (2026-12-20) are
// absorbed by the consecutive-failure threshold in failure-alerts.js.
const AUTH_RETRY_ATTEMPTS = 5;

async function fetchOpportunities(user, accessToken) {
  let result = await requestOpportunities(user, accessToken);

  for (let attempt = 1; result.authFail && attempt <= AUTH_RETRY_ATTEMPTS; attempt++) {
    console.log(`[${user.name}] opportunities fetch auth-failed (${result.detail}) — retrying (${attempt}/${AUTH_RETRY_ATTEMPTS}) in 5s`);
    await sleep(5000);
    result = await requestOpportunities(user, accessToken);
  }

  if (result.authFail) {
    throw new Error(`Auth failed after ${AUTH_RETRY_ATTEMPTS} retries, right after a successful token refresh: ${result.detail}`);
  }

  return result.opportunities;
}

async function notify(topic, title, message) {
  const res = await fetch(`https://ntfy.sh/${topic}`, {
    method: "POST",
    headers: {
      Title: title,
      Priority: "high",
      Tags: "moneybag",
    },
    body: message,
  });
  return res.ok;
}

function loadSeenIds(seenFile) {
  if (!existsSync(seenFile)) return new Set();
  try {
    return new Set(JSON.parse(readFileSync(seenFile, "utf-8")));
  } catch {
    return new Set();
  }
}

function saveSeenIds(seenFile, ids) {
  writeFileSync(seenFile, JSON.stringify([...ids]));
}

async function runForUser(user) {
  const { accessToken, refreshToken } = await refreshAccessToken(user);

  try {
    await saveRefreshToken(user, refreshToken);
  } catch (err) {
    // Pass on gh's stderr only: err.message and err.spawnargs hold the full
    // command line, including the new token, and would end up in the run log.
    throw new ActionRequiredError(
      "Askable refresh token NOT saved",
      `Refresh succeeded but writing the rotated token back to ${user.refreshSecretName} failed. The old refresh token is now burned — the next run will fail unless this is fixed by hand.`,
      err.stderr?.toString().trim() || err.code
    );
  }

  const opportunities = await fetchOpportunities(user, accessToken);

  if (process.env.LIST_ONLY === "true") {
    const seenDebug = loadSeenIds(user.seenFile);
    console.log(`[${user.name}] currently live:`);
    for (const opp of opportunities) {
      const incentive = opp.config?.incentive;
      const reward = incentive ? `${incentive.currency_symbol}${incentive.value}` : "reward unknown";
      const state = seenDebug.has(opp._id) ? "live-last-poll" : "NEW-THIS-POLL";
      const ageDays = ((Date.now() - opportunityRefTime(opp)) / 86400000).toFixed(1);
      const freshFlag = isFresh(opp) ? `fresh ${ageDays}d` : `STALE ${ageDays}d`;
      console.log(`  - ${opp._id} | ${state} | ${freshFlag} | ${opportunityTitle(opp) || "(untitled)"} | ${reward} | ${opportunityTypeLabel(opp.type)} | ${opp.status} | approved ${opp.approved_date}`);
    }
    console.log(`[${user.name}] ${opportunities.length} live total`);
    return;
  }

  const seen = loadSeenIds(user.seenFile); // ids that were live at the previous poll
  const liveIds = new Set(opportunities.map((o) => o._id));

  // Alert on first sighting. A two-poll confirmation used to sit here (added
  // 2026-09-09 to drop reissues that vanished within one poll), but the
  // freshness gate alone covers those reissues, and the extra poll cost ~5 min —
  // on 2026-10-06 a 5-minute £5 survey filled before it could ever alert.
  const firstSeen = opportunities.filter((o) => !seen.has(o._id));

  const toAlert = firstSeen.filter(isFresh);
  for (const opp of firstSeen.filter((o) => !isFresh(o))) {
    const ageDays = ((Date.now() - opportunityRefTime(opp)) / 86400000).toFixed(1);
    console.log(`[${user.name}] suppressed stale reissue (approved ${ageDays}d ago): ${opp._id} ${opportunityTitle(opp) || "(untitled)"}`);
  }

  if (toAlert.length === 0) {
    console.log(`[${user.name}] No new opportunities. (${opportunities.length} live)`);
  } else {
    console.log(`[${user.name}] ${toAlert.length} new opportunit${toAlert.length === 1 ? "y" : "ies"} found`);
    for (const opp of toAlert) {
      const incentive = opp.config?.incentive;
      const reward = incentive ? `${incentive.currency_symbol}${incentive.value}` : "reward unknown";
      const title = opportunityTitle(opp) || "New Askable opportunity";
      const typeLabel = opportunityTypeLabel(opp.type);
      await notify(user.ntfyTopic, `New Askable opportunity - ${reward} - ${typeLabel}`, title);
    }
  }

  // `seen` is this run's full live set. An opportunity that disappears for a
  // full poll and later returns counts as a first sighting again, so genuine
  // reopenings (e.g. an AI interview freeing a slot) still alert, subject to the
  // freshness gate (2026-09-08: the old merge-forever behavior suppressed those
  // reopenings permanently after the first alert).
  saveSeenIds(user.seenFile, liveIds);
}

async function main() {
  const active = USERS.filter((u) => u.refreshToken && u.userId && u.ntfyTopic);
  const skipped = USERS.filter((u) => !active.includes(u));

  for (const u of skipped) {
    console.log(`[${u.name}] skipped — missing refresh token, user id, or ntfy topic`);
  }

  if (active.length === 0) {
    console.error("No users configured (need refresh token + user id + ntfy topic for at least one)");
    process.exit(1);
  }

  const failureState = loadFailureState(FAILURE_STATE_FILE);
  let failures = 0;
  for (const user of active) {
    const send = (title, message) => notify(user.ntfyTopic, title, message);
    try {
      await runForUser(user);
      failureState[user.name] = await recordSuccess(failureState[user.name], send);
    } catch (err) {
      console.error(`[${user.name}]`, err);
      failures++;
      failureState[user.name] = await recordFailure(failureState[user.name], err, send);
    }
  }
  saveFailureState(FAILURE_STATE_FILE, failureState);

  if (failures > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
