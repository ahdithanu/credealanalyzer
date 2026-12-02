/**
 * How much of a change this eval can actually see.
 *
 * Every rate in the results table is a count over a small denominator. The
 * holdout has 40 stated fields and 56 absent ones, and an interval on a
 * proportion from 40 trials is roughly a quarter of the scale wide. A version
 * that moves coverage from 0.800 to 0.850 has moved it by a fifth of the
 * interval, which is to say it may not have moved it at all.
 *
 * This module exists so that claim is checkable rather than felt. It turns
 * "n is small" from a caveat in prose into a number printed beside the rate.
 *
 * ── THE TRAP THIS MODULE IS SHAPED TO AVOID ──────────────────────────────────
 *
 * The obvious way to measure an eval's noise is to run it twice and compare.
 * Do that here and it reports ZERO. tableReader is a deterministic parser over
 * fixed documents against fixed labels, so a second run is identical, every
 * time, by construction.
 *
 * A noise check that answers 0.000 would license hillclimbing on a 12-property
 * holdout — it would certify, in good faith, that every one-field wobble is
 * signal. That is this project's recurring failure in its most sophisticated
 * form yet: a control reporting success without observing the thing it names.
 * Run-to-run variance is not this eval's noise; it is the one source of noise
 * this eval provably does not have.
 *
 * The noise that is actually here:
 *
 *   1. SAMPLING. The holdout is a draw of properties from a population of
 *      filings. A different draw gives different rates. This is what
 *      `wilsonInterval` and `minimumDetectableEffect` quantify.
 *   2. LABELLING. One labeller, no second pass, two labels recorded as
 *      disputable. The eval already measures this directly by scoring an
 *      "(alternate labels)" set from `alternateTruth` — a sensitivity run, not
 *      an estimate.
 *   3. THE MODEL, once a model-based extractor runs. That one IS stochastic,
 *      and then repeat-run variance becomes real and has to be measured
 *      separately. It is not measured here because nothing stochastic has run.
 *
 * So: no `measureNoise()` function is offered. There is nothing honest for it
 * to return yet, and a function that returned 0.000 would be worse than its
 * absence.
 */

/**
 * Wilson score interval for a proportion.
 *
 * Wilson rather than the normal approximation because the rates here live at
 * the edges — hallucination at 1/56, accuracy at 32/32 — where the normal
 * interval runs below zero or above one and stops meaning anything. Wilson
 * stays inside [0, 1] and does not collapse to a point at k = 0 or k = n.
 *
 * Returns null for n = 0, matching `score.js`: a rate with no denominator is
 * not a rate, and must never read as a measured zero.
 *
 * @param {number} successes
 * @param {number} n
 * @param {number} [z] 1.96 = 95%
 * @returns {{p:number, lo:number, hi:number, n:number, width:number}|null}
 */
export function wilsonInterval(successes, n, z = 1.96) {
  if (!Number.isFinite(n) || n <= 0) return null;
  if (!Number.isFinite(successes) || successes < 0 || successes > n) {
    throw new Error(`successes out of range: ${successes} of ${n}`);
  }
  const p = successes / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const centre = (p + z2 / (2 * n)) / denom;
  const spread = (z / denom) * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n));
  const lo = Math.max(0, centre - spread);
  const hi = Math.min(1, centre + spread);
  return { p, lo, hi, n, width: hi - lo };
}

/**
 * The smallest change in a rate this eval could distinguish from chance.
 *
 * Deliberately the UNPAIRED two-sample figure, which is the conservative one.
 * Two extractors scored on the same holdout are a paired comparison, and the
 * paired test (see `mcnemarExact`) can resolve a smaller difference because it
 * only looks at the items that changed. Use this for planning — "how much more
 * labelling buys me the ability to see five points" — and use McNemar for
 * judging a comparison that has actually been run.
 *
 * Reporting the conservative number next to a result is the right way round:
 * it overstates how much evidence a change needs, which fails toward not
 * believing an improvement rather than toward believing one.
 *
 * @param {{p:number, n:number, alpha?:number, power?:number}} opts
 * @returns {number|null} absolute change in the rate, or null when n = 0
 */
export function minimumDetectableEffect({
  p, n, alpha = 0.05, power = 0.8, assumed = false,
} = {}) {
  if (!Number.isFinite(n) || n <= 0) return null;
  if (!Number.isFinite(p) || p < 0 || p > 1) throw new Error(`p out of range: ${p}`);
  const zAlpha = zForTwoSided(alpha);
  const zBeta = zForPower(power);

  // THE BOUNDARY, which is where this would otherwise lie to you.
  //
  // The normal variance p(1-p) is ZERO at p = 0 and p = 1, so the raw formula
  // answers 0.000 for a 32/32 accuracy or a 0/115 hallucination rate: a claim
  // that the eval can resolve an arbitrarily small change, made at exactly the
  // point where it has seen the least. Both of those rates are real rows in the
  // results table, so this is not a hypothetical.
  //
  // An observed 32/32 does not mean the true rate is 1. The Wilson interval
  // puts it as low as 0.893. So for an OBSERVED rate the variance is computed
  // at the Wilson centre — the same shrinkage Agresti and Coull use — which is
  // bounded away from 0 and 1 and goes to the observed p as n grows. At 32/32
  // that yields about 0.16 rather than 0.000: the eval can see a sixteen-point
  // regression from perfect and not a one-point one, which is the truth.
  //
  // `assumed: true` turns the shrinkage off, for PLANNING against a rate
  // nobody has observed yet. `requiredN` is the same question in the other
  // direction and takes an assumed p, so it never shrinks.
  const z2 = zAlpha * zAlpha;
  const pVar = assumed ? p : (p * n + z2 / 2) / (n + z2);

  const mde = (zAlpha + zBeta) * Math.sqrt((2 * pVar * (1 - pVar)) / n);
  return Math.min(1, mde);
}

/**
 * How many observations to detect a change of `delta` around `p`.
 *
 * The planning direction of the function above. Answers the only question that
 * matters when the eval cannot see: how much more labelling.
 */
export function requiredN({ p, delta, alpha = 0.05, power = 0.8 } = {}) {
  if (!Number.isFinite(delta) || delta <= 0) throw new Error(`delta must be positive: ${delta}`);
  if (!Number.isFinite(p) || p < 0 || p > 1) throw new Error(`p out of range: ${p}`);
  const zAlpha = zForTwoSided(alpha);
  const zBeta = zForPower(power);
  return Math.ceil(((zAlpha + zBeta) ** 2 * 2 * p * (1 - p)) / (delta * delta));
}

/**
 * True when a change of `delta` is larger than this eval can resolve.
 *
 * The guard the rest of the harness is built like: it answers "could we have
 * seen this" before anyone asks "did it get better". A false here does not mean
 * the change did nothing — it means this eval cannot tell, which is a different
 * and more honest statement than a number going up.
 */
export function detectable(delta, { p, n, alpha = 0.05, power = 0.8 } = {}) {
  const mde = minimumDetectableEffect({ p, n, alpha, power });
  if (mde === null) return false;
  return Math.abs(delta) >= mde;
}

/**
 * Exact two-sided McNemar test, for two extractors scored on the SAME items.
 *
 * `b` and `c` are the discordant counts: items the first got right and the
 * second got wrong, and the reverse. Items both got right, or both wrong, carry
 * no information about which is better and are correctly ignored — that is the
 * whole point of pairing, and why it resolves smaller differences than the
 * unpaired figure above.
 *
 * Uses the exact binomial rather than the chi-square approximation because the
 * discordant counts here are single digits, where chi-square is not to be
 * trusted.
 *
 * Returns p = 1 when nothing is discordant: two extractors that differ on no
 * item give no evidence that either is better. Not 0, which would read as
 * a perfectly significant difference.
 *
 * @returns {{p:number, b:number, c:number, discordant:number}}
 */
export function mcnemarExact(b, c) {
  for (const [name, v] of [['b', b], ['c', c]]) {
    if (!Number.isInteger(v) || v < 0) throw new Error(`${name} must be a non-negative integer: ${v}`);
  }
  const d = b + c;
  if (d === 0) return { p: 1, b, c, discordant: 0 };

  const k = Math.min(b, c);
  // Two-sided exact binomial about p = 0.5: twice the lower tail, capped.
  let tail = 0;
  for (let i = 0; i <= k; i++) tail += Math.exp(logChoose(d, i) + d * Math.log(0.5));
  return { p: Math.min(1, 2 * tail), b, c, discordant: d };
}

/**
 * The smallest net discordance that would reach significance at `d` disagreements.
 *
 * Read as: "these two versions differ on `d` items; unless at least this many
 * more went one way than the other, the comparison cannot distinguish them."
 * Returns null when no split of `d` reaches significance — which is the useful
 * answer for small `d`, and is why a version differing on five items can never
 * be shown better on those five alone.
 */
export function smallestSignificantFlip(d, alpha = 0.05) {
  if (!Number.isInteger(d) || d < 0) throw new Error(`d must be a non-negative integer: ${d}`);
  // Search from the most even split DOWNWARD, so the first significant k is
  // the largest one, and `d - 2k` is therefore the SMALLEST net difference
  // that still reaches significance. Searching upward from k = 0 returns the
  // most extreme split instead — true, but the opposite of the question.
  for (let k = Math.floor(d / 2); k >= 0; k--) {
    // k = the smaller arm; net difference is d - 2k.
    if (mcnemarExact(k, d - k).p <= alpha) return d - 2 * k;
  }
  return null;
}

/**
 * The resolution of each rate in a `scoreCorpus` result.
 *
 * Takes the metrics object the scorer returns and answers, per rate, how small
 * a change that rate could have shown. Pairing it with the rate at the point of
 * printing is the whole intent: a coverage of 0.800 means something different
 * when the set could have resolved 0.05 than when it could only have resolved
 * 0.26, and a reader given the first number without the second will reliably
 * over-read it.
 *
 * Denominators come from the counts rather than being passed in, because the
 * denominator IS the thing that varies and asking a caller to supply it is
 * asking them to get it wrong. Two of these are properties of the set and two
 * of the extractor:
 *
 *   coverage, hallucinationRate — fixed by the labels, same for every extractor
 *   answerAccuracy, groundedness — depend on how much this extractor answered
 *
 * A rate that is null (no denominator) resolves to null here too, never to a
 * number, for the same reason `score.js` returns null rather than 0.
 *
 * @param {Object} metrics a `scoreCorpus` return value
 * @returns {Object} rate name -> {k, n, p, interval, mde} | null
 */
export function rateResolution(metrics = {}, { alpha = 0.05, power = 0.8 } = {}) {
  const c = metrics.counts || {};
  const n0 = (v) => (Number.isFinite(v) ? v : 0);
  const hit = n0(c.hit);
  const error = n0(c.error);
  const miss = n0(c.miss);
  const hallucination = n0(c.hallucination);
  const correctAbstention = n0(c.correct_abstention);

  const answered = hit + error;
  const stated = answered + miss;
  const absent = hallucination + correctAbstention;

  const groundedChecked = n0(metrics.groundedChecked);
  // `groundedTrue` when the scorer supplies it; otherwise recovered from the
  // rate, which is exact because the rate is a quotient of these two integers.
  const groundedTrue = Number.isFinite(metrics.groundedTrue)
    ? metrics.groundedTrue
    : Math.round(n0(metrics.groundedness) * groundedChecked);

  const cell = (k, n) => {
    if (n <= 0) return null;
    const interval = wilsonInterval(k, n);
    return { k, n, p: interval.p, interval, mde: minimumDetectableEffect({ p: interval.p, n, alpha, power }) };
  };

  return {
    answerAccuracy: cell(hit, answered),
    coverage: cell(answered, stated),
    hallucinationRate: cell(hallucination, absent),
    groundedness: metrics.groundedness === null || metrics.groundedness === undefined
      ? null
      : cell(groundedTrue, groundedChecked),
  };
}

/** Formats an interval the way the results table prints it. */
export function formatInterval(interval, places = 3) {
  if (!interval) return 'null';
  return `${interval.lo.toFixed(places)}–${interval.hi.toFixed(places)}`;
}

// ── numerics ────────────────────────────────────────────────────────────────

/** log(n choose k), via log-gamma, so a 500-item corpus does not overflow. */
function logChoose(n, k) {
  return logGamma(n + 1) - logGamma(k + 1) - logGamma(n - k + 1);
}

/** Lanczos approximation; accurate well past any n this corpus will reach. */
function logGamma(x) {
  const g = [
    676.5203681218851, -1259.1392167224028, 771.32342877765313,
    -176.61502916214059, 12.507343278686905, -0.13857109526572012,
    9.9843695780195716e-6, 1.5056327351493116e-7,
  ];
  if (x < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * x)) - logGamma(1 - x);
  const z = x - 1;
  let a = 0.99999999999980993;
  const t = z + 7.5;
  for (let i = 0; i < g.length; i++) a += g[i] / (z + i + 1);
  return 0.5 * Math.log(2 * Math.PI) + (z + 0.5) * Math.log(t) - t + Math.log(a);
}

/**
 * Only the handful of levels this harness uses, by table.
 *
 * A general inverse normal would be more code and more to get wrong, for
 * levels nobody is going to ask for. An unsupported level throws rather than
 * falling back to a nearby one, because silently reporting a 95% figure for a
 * requested 99% is exactly the kind of quiet substitution this file exists to
 * argue against.
 */
const Z_TWO_SIDED = { 0.1: 1.6449, 0.05: 1.9600, 0.01: 2.5758 };
const Z_POWER = { 0.8: 0.8416, 0.9: 1.2816, 0.95: 1.6449 };

function zForTwoSided(alpha) {
  const z = Z_TWO_SIDED[alpha];
  if (z === undefined) throw new Error(`unsupported alpha: ${alpha} (have ${Object.keys(Z_TWO_SIDED).join(', ')})`);
  return z;
}

function zForPower(power) {
  const z = Z_POWER[power];
  if (z === undefined) throw new Error(`unsupported power: ${power} (have ${Object.keys(Z_POWER).join(', ')})`);
  return z;
}
