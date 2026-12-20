// Decides when a failing run is worth an ntfy alert. State is kept per user in
// failure-state.json, which the workflow commits so it survives between runs.
//
// - Ordinary errors alert once FAILURE_ALERT_THRESHOLD runs in a row have
//   failed, whatever the cause: one-off blips stay quiet, real outages don't.
// - Errors that need a person (ActionRequiredError) alert on the first failure.
// - Each outage alerts once, then sends one message when it recovers.

import { readFileSync, writeFileSync, existsSync } from "fs";

// Runs are ~5 min apart, so 3 means an alert roughly 10-15 min into an outage.
export const FAILURE_ALERT_THRESHOLD = 3;

export class ActionRequiredError extends Error {
  constructor(title, alertMessage, detail) {
    super(detail ? `${title}: ${detail}` : title);
    this.name = "ActionRequiredError";
    this.title = title;
    this.alertMessage = alertMessage;
  }
}

export function loadFailureState(file) {
  if (!existsSync(file)) return {};
  try {
    return JSON.parse(readFileSync(file, "utf-8")) || {};
  } catch {
    return {};
  }
}

export function saveFailureState(file, state) {
  writeFileSync(file, JSON.stringify(state) + "\n");
}

// `send(title, message)` resolves true once ntfy has accepted the message. An
// undelivered alert isn't recorded as sent, so the next run tries again.
async function trySend(send, title, message) {
  try {
    return await send(title, message);
  } catch (err) {
    console.error(`ntfy send failed (${title}):`, err);
    return false;
  }
}

// Both functions take a user's previous state (undefined when healthy) and
// return the next one. `failures` stops at the threshold so a long outage
// doesn't create a state commit every run.
export async function recordFailure(prev, err, send) {
  const failures = Math.min((prev?.failures ?? 0) + 1, FAILURE_ALERT_THRESHOLD);
  const alerted = prev?.alerted ?? null;

  let alert = null;
  if (err instanceof ActionRequiredError) {
    // Still sent mid-outage if it's a different problem from the one reported.
    if (alerted !== err.title) alert = { title: err.title, message: err.alertMessage };
  } else if (!alerted && failures >= FAILURE_ALERT_THRESHOLD) {
    const detail = String(err?.message ?? err).slice(0, 300);
    alert = {
      title: "Askable monitor is failing",
      message: `${FAILURE_ALERT_THRESHOLD} checks in a row have failed, so new opportunities are being missed. Latest error: ${detail}`,
    };
  }

  const sent = alert && (await trySend(send, alert.title, alert.message));
  return { failures, alerted: sent ? alert.title : alerted };
}

export async function recordSuccess(prev, send) {
  if (!prev?.alerted) return undefined;
  const sent = await trySend(send, "Askable monitor recovered", "Checks are working again.");
  return sent ? undefined : prev;
}
