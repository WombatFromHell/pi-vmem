import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { estimateRequestHorizon, HorizonTracker } from "../src/core/horizon.ts";

describe("request horizon", () => {
  it("has nothing to say before it has seen two boundaries", () => {
    assert.deepEqual(estimateRequestHorizon([]), { requests: 0, samples: 0 });
  });

  it("discounts a short sample so one long task cannot set the horizon", () => {
    const one = estimateRequestHorizon([40]);
    assert.equal(one.requests, 20, "half the only observation");
    assert.equal(one.samples, 1);
  });

  it("keeps the mean of a steady task and discounts a spiky one", () => {
    assert.equal(estimateRequestHorizon([10, 10, 10]).requests, 10);
    const spiky = estimateRequestHorizon([2, 40, 2]);
    assert.ok(spiky.requests < 14.7, "mean 14.7 minus its stddev");
  });

  it("never exceeds what the session demonstrated", () => {
    // mean 6 minus one stddev (0.82) is 5.18; a window of 5 clamps it down.
    assert.ok(Math.abs(estimateRequestHorizon([5, 6, 7]).requests - 5.18) < 0.01);
    assert.equal(estimateRequestHorizon([5, 6, 7], 5).requests, 5);
  });

  it("tracks requests between boundaries", () => {
    const tracker = new HorizonTracker();
    tracker.observeRequest(true); // first boundary: nothing recorded yet
    for (let i = 0; i < 5; i++) tracker.observeRequest(false);
    tracker.observeRequest(true); // closes a 5-request interval
    for (let i = 0; i < 9; i++) tracker.observeRequest(false);
    tracker.observeRequest(true); // closes a 9-request interval
    assert.equal(tracker.samples, 2);
    assert.equal(tracker.estimate().requests, 3.5, "two samples are discounted (mean 7 / 2)");
  });

  it("drops the old goal's horizon on reset", () => {
    const tracker = new HorizonTracker();
    for (let round = 0; round < 2; round++) {
      tracker.observeRequest(true);
      for (let i = 0; i < 12; i++) tracker.observeRequest(false);
      tracker.observeRequest(true);
    }
    assert.ok(tracker.estimate().requests > 0);
    tracker.reset();
    assert.equal(tracker.estimate().requests, 0);
  });
});
