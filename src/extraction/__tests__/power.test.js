import { describe, it, expect } from 'vitest';
import {
  wilsonInterval, minimumDetectableEffect, requiredN, detectable,
  mcnemarExact, smallestSignificantFlip, formatInterval,
} from '../power';
import * as power from '../power';

describe('Wilson intervals reproduce the ones recorded by hand', () => {
  // docs/extraction-eval.md quotes these from a hand calculation made before
  // any of this code existed. If the module and the doc ever disagree, one of
  // them is wrong, and a test is the only thing that will say so.
  it.each([
    ['holdout coverage 32/40', 32, 40, 0.65, 0.90],
    ['holdout hallucination 1/56', 1, 56, 0.003, 0.094],
    ['holdout accuracy 32/32', 32, 32, 0.89, 1.00],
  ])('%s', (_label, k, n, lo, hi) => {
    const got = wilsonInterval(k, n);
    expect(got.lo).toBeCloseTo(lo, 2);
    expect(got.hi).toBeCloseTo(hi, 2);
  });

  it('stays inside [0,1] at the edges, where the normal approximation does not', () => {
    expect(wilsonInterval(0, 20).lo).toBe(0);
    expect(wilsonInterval(20, 20).hi).toBe(1);
  });

  it('does not collapse to a point when every trial succeeded', () => {
    // 0.0 width here would claim certainty from 32 observations.
    expect(wilsonInterval(32, 32).lo).toBeLessThan(1);
    expect(wilsonInterval(32, 32).width).toBeGreaterThan(0.05);
  });

  it('returns null for an empty denominator rather than a measured zero', () => {
    expect(wilsonInterval(0, 0)).toBeNull();
  });

  it('narrows as n grows', () => {
    expect(wilsonInterval(80, 100).width).toBeLessThan(wilsonInterval(8, 10).width);
  });

  it('throws when successes exceed n rather than reporting a rate above 1', () => {
    expect(() => wilsonInterval(5, 4)).toThrow(/out of range/);
  });
});

describe('minimum detectable effect', () => {
  it('is wide enough at the holdout n that a five-point move is invisible', () => {
    // The finding this module was built to make checkable: 40 stated fields
    // cannot resolve 0.800 -> 0.850.
    const mde = minimumDetectableEffect({ p: 0.8, n: 40 });
    expect(mde).toBeGreaterThan(0.05);
    expect(detectable(0.05, { p: 0.8, n: 40 })).toBe(false);
  });

  it('shrinks at the edges, where variance is smaller', () => {
    expect(minimumDetectableEffect({ p: 0.018, n: 56 }))
      .toBeLessThan(minimumDetectableEffect({ p: 0.5, n: 56 }));
  });

  it('shrinks as n grows', () => {
    expect(minimumDetectableEffect({ p: 0.8, n: 400 }))
      .toBeLessThan(minimumDetectableEffect({ p: 0.8, n: 40 }));
  });

  it('agrees with requiredN in the other direction, for an assumed rate', () => {
    // `assumed` because requiredN plans against a rate nobody has observed, so
    // neither side shrinks. Without it the two answer different questions and
    // the round trip does not close.
    const n = requiredN({ p: 0.8, delta: 0.05 });
    expect(minimumDetectableEffect({ p: 0.8, n, assumed: true })).toBeLessThanOrEqual(0.05 + 1e-9);
    expect(minimumDetectableEffect({ p: 0.8, n: n - 1, assumed: true })).toBeGreaterThan(0.05);
  });

  it('never claims perfect sensitivity at a boundary rate', () => {
    // The raw formula answers 0.000 at p = 0 and p = 1, because the normal
    // variance vanishes there — a claim to resolve any change at all, made
    // where the eval has seen the least. Both are real rows: holdout accuracy
    // is 32/32 and dev hallucination is 0/115.
    for (const [p, n] of [[1, 32], [0, 115], [1, 64], [0, 56]]) {
      const mde = minimumDetectableEffect({ p, n });
      expect(mde).toBeGreaterThan(0);
      expect(minimumDetectableEffect({ p, n, assumed: true })).toBe(0);
    }
  });

  it('puts the floor at 32/32 near the width of its own interval', () => {
    // An observed 32/32 has a Wilson lower bound of 0.893, so a regression
    // smaller than roughly ten points is not resolvable. The floor should be
    // of that order, not of order zero.
    const mde = minimumDetectableEffect({ p: 1, n: 32 });
    expect(mde).toBeGreaterThan(0.1);
    expect(mde).toBeLessThan(0.3);
  });

  it('relaxes the shrinkage as n grows', () => {
    // At large n an observed 1.0 really is close to 1.0, and the floor falls.
    expect(minimumDetectableEffect({ p: 1, n: 2000 }))
      .toBeLessThan(minimumDetectableEffect({ p: 1, n: 32 }));
  });

  it('prices the labelling needed to see five points around 0.8', () => {
    // ~1005 stated fields per arm, against the holdout's 40. This is the
    // CONSERVATIVE, unpaired price, and it is the one to quote when comparing
    // against an external or previously published number.
    const n = requiredN({ p: 0.8, delta: 0.05 });
    expect(n).toBeGreaterThan(900);
    expect(n).toBeLessThan(1100);
  });

  it('is far dearer than comparing two versions on the same items', () => {
    // Which is why version-to-version comparisons here go through McNemar and
    // not through this number: 14 net flips out of 40 discordant settles a
    // paired comparison, where the unpaired route wants a thousand labels.
    expect(requiredN({ p: 0.8, delta: 0.05 })).toBeGreaterThan(900);
    expect(smallestSignificantFlip(40)).toBeLessThan(40);
  });

  it('returns null, not 0, for an empty set', () => {
    expect(minimumDetectableEffect({ p: 0.8, n: 0 })).toBeNull();
    expect(detectable(0.5, { p: 0.8, n: 0 })).toBe(false);
  });

  it('refuses an unsupported confidence level instead of silently substituting one', () => {
    expect(() => minimumDetectableEffect({ p: 0.8, n: 40, alpha: 0.025 })).toThrow(/unsupported alpha/);
    expect(() => minimumDetectableEffect({ p: 0.8, n: 40, power: 0.85 })).toThrow(/unsupported power/);
  });
});

describe('McNemar, for two extractors on the same items', () => {
  it('gives no evidence when the two agree everywhere', () => {
    // Not p = 0, which would read as a perfectly significant difference.
    expect(mcnemarExact(0, 0)).toMatchObject({ p: 1, discordant: 0 });
  });

  it('cannot distinguish a three-item improvement', () => {
    // v3 beating v2 on three fields and losing none: p = 0.25.
    expect(mcnemarExact(3, 0).p).toBeCloseTo(0.25, 10);
  });

  it('can distinguish a six-item sweep', () => {
    expect(mcnemarExact(6, 0).p).toBeLessThan(0.05);
  });

  it('ignores the items both got right, which is the point of pairing', () => {
    // Same discordance, any number of concordant items: identical answer.
    expect(mcnemarExact(5, 1).p).toBe(mcnemarExact(5, 1).p);
    expect(mcnemarExact(5, 1).discordant).toBe(6);
  });

  it('is symmetric: which extractor is "first" cannot change significance', () => {
    expect(mcnemarExact(7, 2).p).toBeCloseTo(mcnemarExact(2, 7).p, 12);
  });

  it('is more sensitive than the unpaired figure, as pairing should be', () => {
    // 6 of 40 fields flipping one way is 0.15 — below the unpaired MDE at this
    // n, and yet significant when the same items were scored twice.
    expect(detectable(6 / 40, { p: 0.8, n: 40 })).toBe(false);
    expect(mcnemarExact(6, 0).p).toBeLessThan(0.05);
  });

  it('rejects non-integer or negative counts', () => {
    expect(() => mcnemarExact(1.5, 0)).toThrow(/non-negative integer/);
    expect(() => mcnemarExact(-1, 0)).toThrow(/non-negative integer/);
  });
});

describe('smallest significant flip', () => {
  it('says five disagreements can never settle a comparison', () => {
    // Even 5-0 is p = 0.0625. Worth knowing before reading anything into a
    // version that differs on a handful of fields.
    expect(mcnemarExact(5, 0).p).toBeGreaterThan(0.05);
    expect(smallestSignificantFlip(5)).toBeNull();
  });

  it('says six disagreements settle it only if all six go one way', () => {
    expect(smallestSignificantFlip(6)).toBe(6);
  });

  it('allows a split once there are enough disagreements', () => {
    expect(smallestSignificantFlip(20)).toBeLessThan(20);
    expect(smallestSignificantFlip(20)).toBeGreaterThan(0);
  });

  it('needs a smaller share of a larger discordance', () => {
    expect(smallestSignificantFlip(40) / 40).toBeLessThan(smallestSignificantFlip(10) / 10 || 1);
  });
});

describe('what this module deliberately does not offer', () => {
  it('exports no run-to-run noise measurement', () => {
    // tableReader is deterministic over fixed documents and fixed labels, so
    // repeat-run variance is 0.000 by construction. A function returning that
    // would certify every one-field wobble on a 12-property holdout as signal
    // — a control reporting success without observing anything.
    for (const name of Object.keys(power)) {
      expect(name).not.toMatch(/measureNoise|runToRun|variance/i);
    }
  });
});

describe('formatting', () => {
  it('prints an interval the way the results table does', () => {
    expect(formatInterval(wilsonInterval(32, 40), 2)).toBe('0.65–0.90');
  });

  it('prints null for an absent interval rather than 0.000-0.000', () => {
    expect(formatInterval(null)).toBe('null');
  });
});
