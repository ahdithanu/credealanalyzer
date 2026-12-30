import { describe, it, expect } from 'vitest';
import { rateResolution } from '../power';
import { scoreCorpus, scoreDocument, OUTCOME } from '../score';
import { resolutionLine, mdeFmt } from '../../../scripts/eval.mjs';

/** The holdout's recorded counts, from docs/extraction-eval.md. */
const HOLDOUT = {
  counts: {
    [OUTCOME.HIT]: 32,
    [OUTCOME.ERROR]: 0,
    [OUTCOME.MISS]: 8,
    [OUTCOME.HALLUCINATION]: 1,
    [OUTCOME.CORRECT_ABSTENTION]: 55,
  },
  groundedness: 1,
  groundedChecked: 33,
  groundedTrue: 33,
};

describe('rateResolution takes its denominators from the counts', () => {
  const r = rateResolution(HOLDOUT);

  it.each([
    ['answerAccuracy', 32, 32],   // hit / (hit + error)
    ['coverage', 32, 40],         // (hit + error) / (hit + error + miss)
    ['hallucinationRate', 1, 56], // hallucination / (hallucination + correct_abstention)
    ['groundedness', 33, 33],
  ])('%s is %i of %i', (rate, k, n) => {
    expect(r[rate].k).toBe(k);
    expect(r[rate].n).toBe(n);
  });

  it('reproduces the published resolutions', () => {
    expect(r.answerAccuracy.mde).toBeCloseTo(0.158, 3);
    expect(r.coverage.mde).toBeCloseTo(0.262, 3);
    expect(r.hallucinationRate.mde).toBeCloseTo(0.114, 3);
  });

  it('carries the interval too, so a rate never prints alone', () => {
    expect(r.coverage.interval.lo).toBeCloseTo(0.652, 3);
    expect(r.coverage.interval.hi).toBeCloseTo(0.895, 3);
  });
});

describe('what varies with the extractor and what does not', () => {
  // Same set, a timid extractor that answers half as much. The fields the
  // documents state and the fields they do not are fixed by the LABELS, so
  // coverage and hallucination keep their denominators; accuracy does not.
  const timid = rateResolution({
    counts: {
      [OUTCOME.HIT]: 16, [OUTCOME.ERROR]: 0, [OUTCOME.MISS]: 24,
      [OUTCOME.HALLUCINATION]: 1, [OUTCOME.CORRECT_ABSTENTION]: 55,
    },
    groundedness: 1, groundedChecked: 16, groundedTrue: 16,
  });
  const bold = rateResolution(HOLDOUT);

  it('keeps the coverage denominator across extractors', () => {
    expect(timid.coverage.n).toBe(bold.coverage.n);
  });

  it('keeps the hallucination denominator across extractors', () => {
    expect(timid.hallucinationRate.n).toBe(bold.hallucinationRate.n);
  });

  it('moves the accuracy denominator with how much was answered', () => {
    expect(timid.answerAccuracy.n).toBe(16);
    expect(bold.answerAccuracy.n).toBe(32);
  });

  it('resolves accuracy worse the less the extractor answered', () => {
    // Answering less does not merely lower coverage; it also costs the eval
    // its ability to say anything about the answers that were given.
    expect(timid.answerAccuracy.mde).toBeGreaterThan(bold.answerAccuracy.mde);
  });
});

describe('absent denominators stay null', () => {
  const empty = rateResolution(scoreCorpus([scoreDocument({ predicted: {}, truth: {} })]));

  it('reports null for a rate with nothing in it', () => {
    expect(empty.answerAccuracy).toBeNull();
    expect(empty.coverage).toBeNull();
  });

  it('reports null groundedness when nothing was checked', () => {
    expect(empty.groundedness).toBeNull();
  });

  it('survives a metrics object with no counts at all', () => {
    expect(() => rateResolution({})).not.toThrow();
    expect(rateResolution({}).coverage).toBeNull();
  });

  it('recovers groundedTrue when the scorer did not supply it', () => {
    // Older cached reports predate the field. The quotient is exact, so
    // rounding it back recovers the integer rather than guessing it.
    const got = rateResolution({ ...HOLDOUT, groundedTrue: undefined, groundedness: 30 / 33, groundedChecked: 33 });
    expect(got.groundedness.k).toBe(30);
  });
});

describe('the printed line', () => {
  const line = resolutionLine({ resolution: rateResolution(HOLDOUT) });

  it('carries the three published figures', () => {
    expect(line).toContain('0.158');
    expect(line).toContain('0.262');
    expect(line).toContain('0.114');
  });

  it('is labelled as a floor, not as a measurement', () => {
    expect(line).toContain('resolves >=');
  });

  it('lines up under the metrics row it qualifies', () => {
    // Both rows indent two spaces then pad the first cell to 16, so the
    // numbers sit in the same columns. If they drift apart the line stops
    // doing the one job it has.
    const metricsRow = `  ${'tableReader'.padEnd(16)} `;
    expect(line.slice(0, metricsRow.length)).toHaveLength(metricsRow.length);
    expect(line.indexOf('0.158')).toBe(metricsRow.length);
  });

  it('prints null, not 0.000, for a rate with no denominator', () => {
    // 0.000 here would claim the set can resolve any change at all — the
    // boundary lie, one layer up in the presentation.
    expect(mdeFmt(null)).toBe(' null');
    expect(resolutionLine({ resolution: rateResolution({}) })).toContain('null');
  });

  it('does not throw on an extractor with no resolution recorded', () => {
    expect(() => resolutionLine({})).not.toThrow();
  });
});
