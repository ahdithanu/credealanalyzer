import { describe, it, expect } from 'vitest';
import { evaluate, measure, SMALL_MULTIFAMILY_BOX } from '../buyBox.js';
import { runModel } from '../finance.js';

/**
 * Three rules from the operator playbook, and the input the third needed.
 *
 *   Rule 5  buy below replacement cost            → HARD
 *   Rule 2  the 1% rule, rent against price       → SOFT
 *   —       other income as its own input         → engine
 *
 * The severities are the playbook's own mapping: price per unit at or above
 * replacement cost FAILS, rent under 1% of price is a REVIEW. One is a bet
 * against a builder who can undercut you; the other reads low in every market
 * where appreciation is doing the work.
 */

const BOX = SMALL_MULTIFAMILY_BOX.key;

/** $120,000 a door, $1,250 a month, against $150,000 to rebuild. */
const fitting = {
  propertyType: 'multifamily',
  units: 20,
  purchasePrice: 2_400_000,
  yearBuilt: 1995,
  vacancyRate: 8,
  grossRevenue: 300_000,
  replacementCostPerUnit: 150_000,
};

const criterion = (r, key) => r.results.find((x) => x.key === key);

describe('rule 5 — buy below replacement cost', () => {
  it('measures price per unit as a percentage of replacement cost', () => {
    // $120,000 against $150,000 is 80% of replacement.
    expect(measure(fitting).pricePerUnitVsReplacementPct).toBeCloseTo(80, 6);
  });

  it('passes a deal bought below replacement cost', () => {
    expect(criterion(evaluate(fitting, BOX), 'pricePerUnitVsReplacementPct').status).toBe('pass');
  });

  it('fails a deal bought above replacement cost, hard', () => {
    const over = { ...fitting, replacementCostPerUnit: 100_000 };   // $120k a door to buy, $100k to build
    const row = criterion(evaluate(over, BOX), 'pricePerUnitVsReplacementPct');
    expect(row.status).toBe('fail');
    expect(row.severity).toBe('hard');
    expect(evaluate(over, BOX).hardFailures.map((f) => f.key))
      .toContain('pricePerUnitVsReplacementPct');
  });

  it('fails a deal bought AT exactly replacement cost', () => {
    // The whole of rule 5 is in this boundary: paying exactly what it costs to
    // build is not buying below replacement cost, and an inclusive bound would
    // pass it. `range` grew an exclusiveMax for this and nothing else.
    const atCost = { ...fitting, replacementCostPerUnit: 120_000 };
    expect(measure(atCost).pricePerUnitVsReplacementPct).toBeCloseTo(100, 6);
    expect(criterion(evaluate(atCost, BOX), 'pricePerUnitVsReplacementPct').status).toBe('fail');
  });

  it('passes a dollar under replacement cost', () => {
    const justUnder = { ...fitting, replacementCostPerUnit: 120_001 };
    expect(criterion(evaluate(justUnder, BOX), 'pricePerUnitVsReplacementPct').status).toBe('pass');
  });

  it('reads UNMEASURED without a replacement cost, never passed', () => {
    // A replacement cost per unit is a number somebody has to go and get. A
    // rule nobody has the input for has not been tested.
    const { replacementCostPerUnit, ...noCost } = fitting;
    expect(measure(noCost).pricePerUnitVsReplacementPct).toBeNull();
    const r = evaluate(noCost, BOX);
    expect(criterion(r, 'pricePerUnitVsReplacementPct').status).toBe('unknown');
    expect(r.verdict).toBe('incomplete');
    expect(r.missing).toContain('pricePerUnitVsReplacementPct');
  });

  it('reads unmeasured on a nonsense replacement cost rather than dividing by it', () => {
    for (const bad of [0, -1, null, 'a lot']) {
      expect(measure({ ...fitting, replacementCostPerUnit: bad }).pricePerUnitVsReplacementPct)
        .toBeNull();
    }
  });

  it('reads unmeasured with no price or no unit count', () => {
    expect(measure({ ...fitting, purchasePrice: undefined }).pricePerUnitVsReplacementPct).toBeNull();
    expect(measure({ ...fitting, units: 0 }).pricePerUnitVsReplacementPct).toBeNull();
  });

  it('says "below" rather than "at most" in its threshold', () => {
    expect(criterion(evaluate(fitting, BOX), 'pricePerUnitVsReplacementPct').threshold)
      .toMatch(/^below /);
  });
});

describe('rule 2 — the 1% rule', () => {
  it('measures monthly rent per unit against price per unit', () => {
    // $300,000 / 20 / 12 = $1,250 a month against $120,000 a door = 1.0417%.
    expect(measure(fitting).rentToPricePct).toBeCloseTo(1.0417, 3);
  });

  it('passes at or above 1% and is a REVIEW below it', () => {
    expect(criterion(evaluate(fitting, BOX), 'rentToPricePct').status).toBe('pass');

    const thin = { ...fitting, grossRevenue: 240_000 };   // $1,000 against $120k = 0.83%
    const row = criterion(evaluate(thin, BOX), 'rentToPricePct');
    expect(row.status).toBe('fail');
    // SOFT: a sanity check on price, not a test an asset passes or fails.
    expect(row.severity).toBe('soft');
    expect(evaluate(thin, BOX).hardFailures.map((f) => f.key)).not.toContain('rentToPricePct');
    expect(evaluate(thin, BOX).verdict).toBe('review');
  });

  it('passes at exactly 1%', () => {
    // "< 1% → review", so the boundary itself clears.
    const exact = { ...fitting, purchasePrice: 2_400_000, grossRevenue: 288_000 };
    expect(measure(exact).rentToPricePct).toBeCloseTo(1, 9);
    expect(criterion(evaluate(exact, BOX), 'rentToPricePct').status).toBe('pass');
  });

  it('prefers in-place revenue, because the rule is about rent being collected', () => {
    const inPlace = { ...fitting, assumptions: { inPlaceRevenue: 240_000 } };
    // The in-place figure, not the $300,000 potential: gross potential flatters
    // this ratio by exactly the vacancy.
    expect(measure(inPlace).rentToPricePct).toBeCloseTo(0.8333, 3);
  });

  it('does NOT count other income as rent', () => {
    // A rent line carrying $40,000 of parking income would pass a test it
    // should not, which is why otherIncome is a separate field.
    const withOther = { ...fitting, grossRevenue: 240_000, otherIncome: 60_000 };
    expect(measure(withOther).rentToPricePct).toBeCloseTo(0.8333, 3);
    expect(criterion(evaluate(withOther, BOX), 'rentToPricePct').status).toBe('fail');
  });

  it('reads unmeasured with no revenue at all', () => {
    const { grossRevenue, ...noRevenue } = fitting;
    expect(measure(noRevenue).rentToPricePct).toBeNull();
    expect(criterion(evaluate(noRevenue, BOX), 'rentToPricePct').status).toBe('unknown');
  });
});

describe('other income as its own input', () => {
  const base = {
    id: 1,
    name: 'Other income',
    propertyType: 'multifamily',
    constructionType: 'acquisition',
    location: 'Columbus, OH',
    purchasePrice: 3_000_000,
    constructionCost: 0,
    units: 40,
    buildingSize: 0,
    grossRevenue: 400_000,
    vacancyRate: 5,
    operatingExpenseRatio: 35,
    downPayment: 30,
    interestRate: 7,
    loanTerm: 30,
    exitCapRate: 7,
    holdPeriod: 5,
    waterfall: null,
  };

  it('reports rent and other income apart', () => {
    const m = runModel({ ...base, otherIncome: 48_000 });
    expect(m.operating.rentRevenue).toBe(400_000);
    expect(m.operating.otherIncome).toBe(48_000);
    // `grossPotentialRevenue` is the STABILISED year, with rent growth already
    // applied, so it is not 448,000 — it is 448/400 of whatever the rent-only
    // deal reports in that same year. The ratio is the claim worth making.
    const rentOnly = runModel(base).operating.grossPotentialRevenue;
    expect(m.operating.grossPotentialRevenue / rentOnly).toBeCloseTo(448 / 400, 9);
  });

  it('defaults to nothing, so an existing deal is unchanged', () => {
    expect(runModel(base).operating.otherIncome).toBe(0);
    expect(runModel(base)).toEqual(runModel({ ...base, otherIncome: 0 }));
  });

  it('lifts the NOI', () => {
    const withOther = runModel({ ...base, otherIncome: 48_000 });
    expect(withOther.operating.stabilizedNOI)
      .toBeGreaterThan(runModel(base).operating.stabilizedNOI);
  });

  it('scales with occupancy, like the rent it sits beside', () => {
    // An empty unit pays no RUBS and parks no car. This is the playbook's own
    // formula: units x rent x 12 plus other income, the whole thing times
    // occupancy.
    const full = runModel({ ...base, otherIncome: 48_000, vacancyRate: 0 });
    const half = runModel({ ...base, otherIncome: 48_000, vacancyRate: 50 });
    expect(half.operating.stabilizedNOI).toBeLessThan(full.operating.stabilizedNOI);
  });

  it('refuses a negative figure rather than crediting a charge as income', () => {
    expect(runModel({ ...base, otherIncome: -10_000 }).operating.otherIncome).toBe(0);
  });

  it('reports nothing on a model that never ran', () => {
    const blank = { ...base };
    delete blank.grossRevenue;
    const m = runModel(blank);
    expect(m.incomplete).toBe(true);
    expect(m.operating.otherIncome).toBeNull();
  });

  it('is not counted as rent by the buy box', () => {
    // The same guard as rule 2's test, stated from the engine side: the two
    // quantities stay apart all the way through.
    const m = runModel({ ...base, otherIncome: 48_000 });
    expect(m.operating.rentRevenue).not.toBe(m.operating.grossPotentialRevenue);
  });
});
