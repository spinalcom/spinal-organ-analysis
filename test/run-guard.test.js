'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { HeldRuns, SkipCounter, formatDuration, isRunSkipped } = require('../dist/runGuard');

/**
 * What the organ does with a trigger that fires while a run of the same analysis is still in
 * progress (src/runGuard.ts): a skipped run is not a failure; a time trigger is counted, a COV
 * change is held until the run is over.
 */

describe('a skipped run is told apart from a failure', () => {
  it('by the mark the module puts on its error, whatever the class', () => {
    class AnalysisRunSkippedError extends Error {
      constructor() {
        super('skipped: the previous run is still in progress');
        this.skipped = true;
      }
    }
    assert.equal(isRunSkipped(new AnalysisRunSkippedError()), true);
    assert.equal(isRunSkipped(new Error('skipped: the previous run is still in progress')), false, 'not by its message');
    assert.equal(isRunSkipped({ skipped: 'yes' }), false);
    assert.equal(isRunSkipped(undefined), false);
    assert.equal(isRunSkipped('skipped'), false);
  });
});

describe('time triggers skipped during a run', () => {
  it('the first of a streak is the one to say; the count comes when the run ends', () => {
    const skips = new SkipCounter();
    assert.equal(skips.note('a'), true);
    assert.equal(skips.note('a'), false);
    assert.equal(skips.note('a'), false);
    assert.equal(skips.note('b'), true, 'each analysis has its own streak');
    assert.equal(skips.take('a'), 3);
    assert.equal(skips.take('a'), 0, 'taken once');
    assert.equal(skips.note('a'), true, 'a new streak after the run ended');
    skips.clear('a');
    assert.equal(skips.take('a'), 0);
    assert.equal(skips.take('b'), 1);
  });
});

describe('COV changes held during a run', () => {
  it('one run per work node and trigger: the last change wins, the order of arrival is kept', () => {
    const held = new HeldRuns();
    assert.equal(held.hold('a', 'room1|cov', { at: 1 }), true);
    assert.equal(held.hold('a', 'room2|cov', { at: 2 }), true);
    assert.equal(held.hold('a', 'room1|cov', { at: 3 }), false, 'already held: replaced');
    assert.equal(held.hold('b', 'room1|cov', { at: 4 }), true);
    assert.equal(held.count('a'), 2);
    assert.deepEqual(held.take('a'), [{ at: 3 }, { at: 2 }]);
    assert.deepEqual(held.take('a'), [], 'taken once');
    assert.equal(held.count('b'), 1);
  });

  it('an analysis that is cleared drops what was held for it', () => {
    const held = new HeldRuns();
    held.hold('a', 'room1|cov', 1);
    held.hold('a', 'room2|cov', 2);
    assert.equal(held.clear('a'), 2);
    assert.equal(held.clear('a'), 0);
    assert.deepEqual(held.take('a'), []);
  });
});

describe('durations in log lines', () => {
  it('are short', () => {
    assert.equal(formatDuration(850.4), '850 ms');
    assert.equal(formatDuration(12_400), '12.4 s');
    assert.equal(formatDuration(185_000), '3 min 05 s');
  });
});
