import { describe, it, expect } from 'vitest';
import {
  unmeasuredInputs, isMeasurable, describeUnmeasured, UNMEASURED, MATERIAL_INPUTS,
} from '../materialInputs';
import { runModel } from '../finance';
import { evaluate, SMALL_MULTIFAMILY_BOX } from '../buyBox';

/**
 * A deal complete in every respect except whichever field a test removes, and
 * priced INSIDE the small-multifamily box ($1m-$3m) so that a verdict here is
 * about the thing under test rather than about the price rule.
 */
const complete = {
  propertyType: 'multifamily',
  constructionType: 'acquisition',
  location: 'Pompano Beach, FL',
  purchasePrice: 2_400_000,
  constructionCost: 0,
  units: 20,
  grossRevenue: 397_200,
  operatingExpenseRatio: 18.4,
  downPayment: 30,
  interestRate: 7,
  loanTerm: 30,
  exitCapRate: 5.6,
  holdPeriod: 5,
  yearBuilt: 1995,
  // Rule 5 needs a replacement cost to test against: $120,000 a door here
  // against $150,000 to rebuild. Without it the deal reads incomplete, because
  // a rule nobody has the input for has not been tested.
  replacementCostPerUnit: 150_000,
  vacancyRate: 8,
};

describe('blank, zero and nonsense are three different answers', () => {
  it.each([
    ['absent entirely', {}, UNMEASURED.BLANK],
    ['undefined', { grossRevenue: undefined }, UNMEASURED.BLANK],
    ['null', { grossRevenue: null }, UNMEASURED.BLANK],
    ['an empty string', { grossRevenue: '' }, UNMEASURED.BLANK],
    ['zero', { grossRevenue: 0 }, UNMEASURED.IMPOSSIBLE_ZERO],
    ['not a number', { grossRevenue: 'ask the broker' }, UNMEASURED.NOT_A_NUMBER],
  ])('%s is unmeasured, for reason %s', (_label, deal, reason) => {
    const [found] = unmeasuredInputs(deal);
    expect(found.key).toBe('grossRevenue');
    expect(found.reason).toBe(reason);
  });

  it('accepts a real figure, including one given as a string', () => {
    expect(isMeasurable({ grossRevenue: 397_200 })).toBe(true);
    expect(isMeasurable({ grossRevenue: '397200' })).toBe(true);
  });

  it('says why the input matters, not just that it is missing', () => {
    expect(unmeasuredInputs({})[0].why).toMatch(/arithmetic on a zero/);
  });

  it('reads for a person', () => {
    expect(describeUnmeasured(unmeasuredInputs({ grossRevenue: 0 })))
      .toBe('Gross revenue entered as zero, which cannot be real');
    expect(describeUnmeasured([])).toBeNull();
  });
});

describe('the layer boundary', () => {
  it('counts a typed zero at the screening layer', () => {
    expect(unmeasuredInputs({ grossRevenue: 0 })).toHaveLength(1);
  });

  it('lets the engine follow a deliberate zero', () => {
    // A calculator does what it is told. The engine's own guards — break-even
    // null rather than 300% when recoveries are the only denominator — are
    // reachable only by passing zero on purpose, and refusing to model it
    // would make them untestable.
    expect(unmeasuredInputs({ grossRevenue: 0 }, { countImpossibleZero: false })).toHaveLength(0);
  });

  it('treats a blank as unmeasured at both layers', () => {
    expect(unmeasuredInputs({})).toHaveLength(1);
    expect(unmeasuredInputs({}, { countImpossibleZero: false })).toHaveLength(1);
  });
});

describe('the list earns its entries', () => {
  it('holds only inputs every return figure is struck on', () => {
    // A guard against drift: adding to this list moves deals out of the
    // comparable set, so it should be a decision, not an accident.
    expect(MATERIAL_INPUTS.map((i) => i.key)).toEqual(['grossRevenue']);
  });
});

describe('A4 — a blank revenue no longer produces confident bad numbers', () => {
  const blank = { ...complete };
  delete blank.grossRevenue;
  const r = runModel(blank);

  it('reports the model as incomplete', () => {
    expect(r.incomplete).toBe(true);
  });

  it.each([
    ['yield on cost', 'yieldOnCost'],
    ['DSCR', 'stabilizedDSCR'],
    ['break-even occupancy', 'breakEvenOccupancy'],
  ])('withholds %s instead of returning a negative one', (_label, key) => {
    // The reported symptom: yield on cost at -1.30%, DSCR at -0.52x. Those are
    // not pessimistic readings, they are arithmetic on a substituted zero.
    expect(r.operating[key]).toBeNull();
  });

  it('withholds the equity multiple instead of returning 0.00x', () => {
    expect(r.returns.equityMultiple).toBeNull();
  });

  it('names what was not measured, so the n/a is not read as a tool failure', () => {
    expect(r.unmeasured.map((u) => u.key)).toEqual(['grossRevenue']);
    expect(r.unmeasured[0].reason).toBe(UNMEASURED.BLANK);
  });

  it('still models the same deal once revenue is supplied', () => {
    const full = runModel(complete);
    expect(full.incomplete).toBeFalsy();
    expect(full.unmeasured).toEqual([]);
    expect(full.operating.stabilizedDSCR).toBeGreaterThan(0);
  });

  it('carries the field on both returns, so no caller branches on the shape', () => {
    expect(Array.isArray(runModel(complete).unmeasured)).toBe(true);
    expect(Array.isArray(runModel(blank).unmeasured)).toBe(true);
  });
});

describe('A5 — deals in the same state get the same verdict', () => {
  const box = SMALL_MULTIFAMILY_BOX.key;

  it('reports unmeasured material inputs on the evaluation', () => {
    const blank = { ...complete };
    delete blank.grossRevenue;
    expect(evaluate(blank, box).unmeasured.map((u) => u.key)).toEqual(['grossRevenue']);
  });

  it('DOES grade the box on revenue now that rule 2 consults it', () => {
    /**
     * THIS TEST USED TO ASSERT THE OPPOSITE, and the change is the point.
     *
     * When P4 landed, the box judged size, price, vintage and occupancy and
     * consulted revenue for none of them — so grading a deal incomplete for a
     * missing revenue would have been a verdict about the wrong thing. That was
     * the documented deviation from the original spec, which asked for exactly
     * that gating.
     *
     * Adopting the playbook's rule 2 — monthly rent against price per unit —
     * puts revenue inside the box. A deal with no revenue has now genuinely not
     * taken a test the box runs, so it reads incomplete, which is what the
     * original spec asked for and is now true for a reason rather than by
     * assertion. The engine remains the layer that WITHHOLDS returns; the box
     * reports that a rule could not be tested.
     */
    const blank = { ...complete };
    delete blank.grossRevenue;
    const r = evaluate(blank, box);
    expect(r.verdict).toBe('incomplete');
    expect(r.missing).toContain('rentToPricePct');
    // And the other criteria are still measured and still met.
    expect(r.hardFailures).toEqual([]);
  });

  it('puts an unmeasured criterion ahead of a hard failure', () => {
    // Two deals, both missing the vintage. One also breaches price. Before,
    // the breach made it "Outside" while the other read "Incomplete", and the
    // difference was which unrelated rule happened to fail.
    const missingVintage = { ...complete, yearBuilt: undefined };
    const alsoPricedOut = { ...missingVintage, purchasePrice: 9_000_000 };

    expect(evaluate(missingVintage, box).verdict).toBe('incomplete');
    expect(evaluate(alsoPricedOut, box).verdict).toBe('incomplete');
  });

  it('still reports the hard failure beside the incomplete verdict', () => {
    // Reported separately, never swallowed: both facts are true.
    const r = evaluate({ ...complete, yearBuilt: undefined, purchasePrice: 9_000_000 }, box);
    expect(r.verdict).toBe('incomplete');
    expect(r.hardFailures.map((f) => f.key)).toContain('price');
  });

  it('still fails a fully measured deal that breaches a hard rule', () => {
    // The reordering must not make a hard failure unreachable.
    const r = evaluate({ ...complete, purchasePrice: 9_000_000 }, box);
    expect(r.unknown).toBe(0);
    expect(r.verdict).toBe('fail');
  });
});
