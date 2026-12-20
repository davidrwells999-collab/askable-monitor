import test from "node:test";
import assert from "node:assert/strict";
import { ActionRequiredError, recordFailure, recordSuccess } from "./failure-alerts.js";

// Feeds a sequence of outcomes (null = success, Error = failure) through the
// state machine and returns the alert titles sent at each step.
async function play(outcomes, { deliver = () => true } = {}) {
  let state;
  const log = [];
  for (const [i, err] of outcomes.entries()) {
    const sent = [];
    const send = async (title) => {
      sent.push(title);
      return deliver(i);
    };
    state = err ? await recordFailure(state, err, send) : await recordSuccess(state, send);
    log.push(sent.join());
  }
  return { log, state };
}

const blip = new Error("HTTP 403");
const expired = new ActionRequiredError("Token expired", "Log in again");
const unsaved = new ActionRequiredError("Token NOT saved", "Fix by hand");
const FAILING = "Askable monitor is failing";
const RECOVERED = "Askable monitor recovered";

test("one or two failures that clear stay silent", async () => {
  const { log, state } = await play([blip, null, blip, blip, null]);
  assert.deepEqual(log, ["", "", "", "", ""]);
  assert.equal(state, undefined);
});

test("third failure in a row alerts once, then recovery alerts once", async () => {
  const { log } = await play([blip, blip, blip, blip, blip, null, null]);
  assert.deepEqual(log, ["", "", FAILING, "", "", RECOVERED, ""]);
});

test("action-required errors alert immediately and don't repeat", async () => {
  const { log } = await play([expired, expired, blip, blip, null]);
  assert.deepEqual(log, ["Token expired", "", "", "", RECOVERED]);
});

test("a new action-required problem alerts during an outage", async () => {
  const { log } = await play([blip, blip, blip, unsaved, expired]);
  assert.deepEqual(log, ["", "", FAILING, "Token NOT saved", "Token expired"]);
});

test("undelivered alerts are retried on the next run", async () => {
  const { log, state } = await play([blip, blip, blip, blip, null, null], {
    deliver: (i) => i !== 2 && i !== 4,
  });
  assert.deepEqual(log, ["", "", FAILING, FAILING, RECOVERED, RECOVERED]);
  assert.equal(state, undefined);
});

test("state stops changing during a long outage", async () => {
  const a = await play(Array(3).fill(blip));
  const b = await play(Array(50).fill(blip));
  assert.deepEqual(a.state, b.state);
});
