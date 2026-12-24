import { describe, it, expect } from 'vitest';
import {
  RATE_TYPE,
  UNPRICEABLE,
  NOT_MODELLED,
  AXES,
  CONSTRAINT_LABEL,
  resolveTermSheet,
  priceTermSheet,
  compareDebtOptions,
  describeOption,
} from '../debtOptions.js';
import { DEFAULT_DEBT_SIZING } from '../finance.js';

/**
 * A coverage-constrained multifamily acquisition: ordinary rent roll against an
 * ordinary price, which is the common case and the one where the lender's
 * coverage floor decides the loan rather than its loan-to-cost cap.
 */
const coverageBound = {
  name: 'Coverage-Bound Multifamily',
  propertyType: 'multifamily',
  constructionType: 'acquisition',
  location: 'Houston, TX',
  purchasePrice: 12_000_000,
  constructionCost: 150_000,
  buildingSize: 90_000,
  units: 120,
  grossRevenue: 1_900_000,
  vacancyRate: 6,
  operatingExpenseRatio: 42,
  downPayment: 30,
  interestRate: 6.5,
  loanTerm: 30,
  exitCapRate: 5.75,
  holdPeriod: 5,
};

/**
 * The same asset with a deliberately strong rent roll, so coverage is loose and
 * the loan-to-cost cap binds instead. The returns this throws off are not
 * realistic and are not meant to be; the fixture exists to exercise the other
 * branch of the sizing test.
 */
const ltcBound = {
  ...coverageBound,
  name: 'LTC-Bound Multifamily',
  purchasePrice: 9_000_000,
  constructionCost: 100_000,
  grossRevenue: 2_600_000,
  vacancyRate: 5,
  operatingExpenseRatio: 38,
  interestRate: 6,
  exitCapRate: 6,
};

const agency = {
  key: 'agency', lender: 'Agency', product: '10yr fixed',
  interestRate: 5.9, loanTerm: 30,
  maxLTC: 0.65, minDSCR: 1.25, minDebtYield: 0.08,
  originationFeePct: 0.5,
};
const bank = {
  key: 'bank', lender: 'Bank', product: '5yr fixed',
  interestRate: 6.8, loanTerm: 25,
  maxLTC: 0.75, minDSCR: 1.20, minDebtYield: 0.09,
  originationFeePct: 1.0,
};
const bridge = {
  key: 'bridge', lender: 'Bridge', product: 'floating + cap',
  interestRate: 8.5, loanTerm: 30,
  maxLTC: 0.80, minDSCR: 1.05, minDebtYield: 0.07,
  originationFeePct: 2.0, rateType: RATE_TYPE.FLOATING,
};

describe('resolveTermSheet', () => {
  it('does NOT default the rate or the term', () => {
    // The whole trap this module exists to avoid. runModel defaults
    // interestRate to 6.5 and loanTerm to 25, which is right for a deal being
    // sketched and catastrophic for a quote: a term sheet with no rate would be
    // priced at the house assumption and sit in the comparison under a lender's
    // name, looking like an offer somebody made.
    const r = resolveTermSheet({ key: 'nameless' });
    expect(r.interestRate).toBeUndefined();
    expect(r.loanTerm).toBeUndefined();
  });

  it('falls back to the house credit box only for limits the sheet is silent on', () => {
    const r = resolveTermSheet({ key: 'partial', minDSCR: 1.35 });
    expect(r.limits.minDSCR).toBe(1.35);
    expect(r.limits.maxLTC).toBe(DEFAULT_DEBT_SIZING.maxLTC);
    expect(r.limits.minDebtYield).toBe(DEFAULT_DEBT_SIZING.minDebtYield);
  });

  it('names an unlabelled sheet after its key, and defaults to fixed at no fee', () => {
    const r = resolveTermSheet({ key: 'k' });
    expect(r.lender).toBe('k');
    expect(r.rateType).toBe(RATE_TYPE.FIXED);
    expect(r.originationFeePct).toBe(0);
  });

  it('keeps a zero limit as a limit rather than filling it in', () => {
    // A lender who will not lend above 0% of cost has a policy, not a missing
    // field, and the engine's sizeDebt documents that distinction too.
    expect(resolveTermSheet({ key: 'none', maxLTC: 0 }).limits.maxLTC).toBe(0);
  });
});

describe('priceTermSheet', () => {
  it('refuses a sheet with no rate instead of pricing it at the house default', () => {
    const o = priceTermSheet(coverageBound, { key: 'norate', loanTerm: 30 });
    expect(o.priced).toBe(false);
    expect(o.unpriceable).toEqual([UNPRICEABLE.NO_RATE]);
    expect(o.loanAmount).toBeUndefined();
    expect(o.model).toBeNull();
  });

  it('refuses a sheet with no amortisation term', () => {
    const o = priceTermSheet(coverageBound, { key: 'noterm', interestRate: 6 });
    expect(o.priced).toBe(false);
    expect(o.unpriceable).toEqual([UNPRICEABLE.NO_TERM]);
  });

  it('reports both reasons when a sheet is empty', () => {
    const o = priceTermSheet(coverageBound, { key: 'empty' });
    expect(o.unpriceable).toEqual([UNPRICEABLE.NO_RATE, UNPRICEABLE.NO_TERM]);
  });

  it('treats a zero-year term as absent, not as a term', () => {
    expect(priceTermSheet(coverageBound, { key: 'z', interestRate: 6, loanTerm: 0 }).unpriceable)
      .toEqual([UNPRICEABLE.NO_TERM]);
  });

  it('sizes to the lender\'s own credit box and names the binding test', () => {
    const o = priceTermSheet(coverageBound, agency);
    expect(o.priced).toBe(true);
    expect(o.loanAmount).toBeGreaterThan(0);
    expect(o.bindingConstraint).toBe('dscr');
    expect(o.constraints).toMatchObject({
      ltc: expect.any(Number), dscr: expect.any(Number), debtYield: expect.any(Number),
    });
    // The binding one is the smallest of the three, by definition of binding.
    expect(o.loanAmount).toBe(Math.min(o.constraints.ltc, o.constraints.dscr, o.constraints.debtYield));
  });

  it('lands the realised coverage exactly on the lender\'s floor when coverage binds', () => {
    // The sharpest available check on the whole pipeline: if the rate were
    // passed as a percent where a decimal is wanted, or the loan sized against
    // the commitment rather than the permanent balance, the delivered coverage
    // would not come back to the floor it was sized to.
    for (const sheet of [agency, bank, bridge]) {
      const o = priceTermSheet(coverageBound, sheet);
      expect(o.bindingConstraint).toBe('dscr');
      expect(o.minDSCR).toBeCloseTo(sheet.minDSCR, 6);
    }
  });

  it('lands the realised leverage on the cap when loan-to-cost binds', () => {
    const o = priceTermSheet(ltcBound, { ...bank, originationFeePct: 0 });
    expect(o.bindingConstraint).toBe('ltc');
    expect(o.ltc).toBeCloseTo(bank.maxLTC, 6);
  });

  it('lends more against a looser loan-to-cost cap, all else equal', () => {
    const tight = priceTermSheet(ltcBound, { key: 't', interestRate: 6, loanTerm: 30, maxLTC: 0.55 });
    const loose = priceTermSheet(ltcBound, { key: 'l', interestRate: 6, loanTerm: 30, maxLTC: 0.75 });
    expect(tight.bindingConstraint).toBe('ltc');
    expect(loose.loanAmount).toBeGreaterThan(tight.loanAmount);
    expect(loose.equityRequired).toBeLessThan(tight.equityRequired);
  });

  it('prices a floating quote but says it is a snapshot, not a hold', () => {
    const o = priceTermSheet(coverageBound, bridge);
    // Still priced: withholding a lender's terms because the tool cannot model
    // the index is its own kind of lie. The qualification travels with it.
    expect(o.priced).toBe(true);
    expect(o.loanAmount).toBeGreaterThan(0);
    expect(o.leveredIRR).not.toBeNull();
    expect(o.notModelled).toContain(NOT_MODELLED.FLOATING_RATE);
  });

  it('carries no floating qualification on a fixed quote', () => {
    expect(priceTermSheet(coverageBound, agency).notModelled).toEqual([]);
  });

  it('settles the origination fee as a fixed point and charges it to equity', () => {
    const free = priceTermSheet(coverageBound, { ...agency, originationFeePct: 0 });
    const paid = priceTermSheet(coverageBound, { ...agency, originationFeePct: 2 });

    expect(free.originationFee).toBe(0);
    expect(free.feePasses).toBe(1);          // nothing to solve
    expect(paid.originationFee).toBeGreaterThan(0);
    expect(paid.feePasses).toBeGreaterThan(1);
    expect(paid.notModelled).not.toContain(NOT_MODELLED.FEE_UNSETTLED);

    // The fee is a share of the loan it settled against, to the dollar.
    expect(paid.originationFee).toBeCloseTo(paid.permanentBalance * 0.02, 0);
    // And it is spent at closing, so the sponsor funds it.
    expect(paid.equityRequired).toBeGreaterThan(free.equityRequired);
  });

  it('scales the fee with the points quoted', () => {
    const half = priceTermSheet(coverageBound, { ...agency, originationFeePct: 0.5 });
    const two = priceTermSheet(coverageBound, { ...agency, originationFeePct: 2 });
    expect(two.originationFee).toBeGreaterThan(half.originationFee * 3);
  });

  it('adds the fee to the deal\'s own financing costs rather than replacing them', () => {
    const withOwn = priceTermSheet(
      { ...coverageBound, financingCosts: 250_000 },
      { ...agency, originationFeePct: 0 },
    );
    const without = priceTermSheet(coverageBound, { ...agency, originationFeePct: 0 });
    expect(withOwn.equityRequired).toBeGreaterThan(without.equityRequired);
  });

  it('passes an interest-only period through only when the sheet states one', () => {
    const silent = priceTermSheet(coverageBound, agency);
    const stated = priceTermSheet(coverageBound, { ...agency, interestOnlyMonths: 36 });
    expect(silent.interestOnlyMonths).toBeNull();
    expect(stated.interestOnlyMonths).toBe(36);
    // Three years of interest-only on an amortising quote is a different loan.
    expect(stated.minDSCR).not.toBeCloseTo(silent.minDSCR, 6);
  });

  it('flags a fee that never settles, so the qualification can actually fire', () => {
    // 25 points is past anything a lender has ever quoted. It is here because a
    // qualification that cannot fire is a control observing nothing: the fee
    // fixed point settles within its six passes for every realistic quote, so
    // the only way to prove FEE_UNSETTLED reaches a reader is to drive it.
    const o = priceTermSheet(coverageBound, { ...agency, originationFeePct: 25 });
    expect(o.priced).toBe(true);
    expect(o.feePasses).toBe(6);
    expect(o.notModelled).toContain(NOT_MODELLED.FEE_UNSETTLED);
  });

  it('always has a credit box to size against, which is why there is no not-honoured flag', () => {
    // The invariant that makes a `sizing-not-honoured` qualification dead code.
    // `honoured` is false only when none of the three lender tests can be
    // evaluated, and resolveTermSheet fills every limit it is not given — so
    // loan-to-cost always evaluates. Even a sheet that tries to clear all three
    // inherits the house box. If this ever fails, the engine's contract has
    // changed and NOT_MODELLED needs that member back.
    expect(NOT_MODELLED).not.toHaveProperty('SIZING_NOT_HONOURED');
    const stripped = priceTermSheet(coverageBound, {
      key: 'nobox', interestRate: 5.9, loanTerm: 30,
      maxLTC: null, minDSCR: null, minDebtYield: null,
    });
    expect(stripped.sizing.honoured).toBe(true);
    expect(stripped.bindingConstraint).not.toBeNull();
  });

  it('withholds every figure on a deal nobody finished entering', () => {
    const blank = { ...coverageBound };
    delete blank.grossRevenue;
    const o = priceTermSheet(blank, agency);
    expect(o.priced).toBe(false);
    expect(o.incomplete).toBe(true);
    expect(o.unmeasured.length).toBeGreaterThan(0);
    expect(o.loanAmount).toBeUndefined();
    expect(o.leveredIRR).toBeUndefined();
    // Not the term sheet's fault, and not reported as one.
    expect(o.unpriceable).toEqual([]);
  });
});

describe('compareDebtOptions', () => {
  it('reports a leader on every axis it can read', () => {
    const r = compareDebtOptions(coverageBound, [agency, bank, bridge]);
    expect(Object.keys(r.leaders).sort()).toEqual([...AXES].sort());
    for (const axis of AXES) expect(r.leaders[axis].key).toBeTruthy();
  });

  it('has NO winner, score or ranking anywhere in its result', () => {
    // The deliberate omission. A ranking would have to weight proceeds against
    // coverage, which pull opposite ways by construction, and whatever weights
    // it chose would be this module's opinion presented as the deal's.
    const r = compareDebtOptions(coverageBound, [agency, bank, bridge]);
    const banned = /winner|best|recommend|score|rank|overall|verdict/i;
    expect(Object.keys(r).filter((k) => banned.test(k))).toEqual([]);
    for (const o of r.options) {
      expect(Object.keys(o).filter((k) => banned.test(k))).toEqual([]);
    }
  });

  it('says so when one option leads on everything', () => {
    // It does happen: the cheapest fixed money can dominate outright, and
    // saying "they disagree" when they do not would be its own distortion.
    const r = compareDebtOptions(coverageBound, [agency, bank, bridge]);
    expect(r.agreement).toBe(true);
    expect(new Set(AXES.map((a) => r.leaders[a].key)).size).toBe(1);
  });

  it('says so when the axes disagree', () => {
    const r = compareDebtOptions(ltcBound, [
      { key: 'tight', lender: 'Tight', interestRate: 5.75, loanTerm: 30, maxLTC: 0.55 },
      { key: 'loose', lender: 'Loose', interestRate: 6.25, loanTerm: 30, maxLTC: 0.75 },
    ]);
    expect(r.agreement).toBe(false);
    expect(r.leaders.proceeds.key).toBe('loose');
    expect(r.leaders.equity.key).toBe('loose');
    expect(r.leaders.dscr.key).toBe('tight');
  });

  it('does not let a loose coverage floor imply a bigger loan', () => {
    // The finding this whole module is for. Bridge quotes the loosest coverage
    // floor of the three — 1.05 against the agency's 1.25 — and lends LESS,
    // because at 8.5% each dollar of loan costs so much more to service. A
    // borrower reading only the credit box would shop the wrong lender.
    const r = compareDebtOptions(coverageBound, [agency, bridge]);
    const [a, b] = r.options;
    expect(b.limits.minDSCR).toBeLessThan(a.limits.minDSCR);
    expect(b.interestRate).toBeGreaterThan(a.interestRate);
    expect(b.loanAmount).toBeLessThan(a.loanAmount);
  });

  it('names the shared binding test when every lender is stopped the same way', () => {
    const r = compareDebtOptions(coverageBound, [agency, bank, bridge]);
    expect(r.sharedBindingConstraint).toBe('dscr');
  });

  it('reports no shared constraint when the lenders are stopped differently', () => {
    // The 2.6x coverage floor is past anything a lender would quote, and is set
    // there deliberately: on this fixture a 1.9x floor still does not bind
    // against a 0.95 cap — the rent roll is strong enough to clear it — and the
    // subject under test is the shared-constraint logic, not the plausibility
    // of the quote. Sizing is the engine's business and has its own tests.
    const r = compareDebtOptions(ltcBound, [
      { key: 'ltcBound', interestRate: 6, loanTerm: 30, maxLTC: 0.55, minDSCR: 1.2 },
      { key: 'dscrBound', interestRate: 6, loanTerm: 30, maxLTC: 0.95, minDSCR: 2.6 },
    ]);
    expect(new Set(r.options.map((o) => o.bindingConstraint)).size).toBe(2);
    expect(r.sharedBindingConstraint).toBeNull();
  });

  it('never claims a shared constraint from a single option', () => {
    const r = compareDebtOptions(coverageBound, [agency]);
    expect(r.sharedBindingConstraint).toBeNull();
    expect(r.trivial).toBe(true);
    expect(r.comparable).toBe(false);
  });

  it('refuses to call a set comparable when one quote is a snapshot', () => {
    const r = compareDebtOptions(coverageBound, [agency, bridge]);
    expect(r.comparable).toBe(false);
    expect(r.incomparable).toEqual([NOT_MODELLED.FLOATING_RATE]);
    // The options are all still there — the caveat is on the comparison.
    expect(r.pricedCount).toBe(2);
  });

  it('calls two fixed quotes comparable', () => {
    const r = compareDebtOptions(coverageBound, [agency, bank]);
    expect(r.comparable).toBe(true);
    expect(r.incomparable).toEqual([]);
  });

  it('names every option tied for a lead rather than picking one', () => {
    const r = compareDebtOptions(coverageBound, [
      { ...agency, key: 'a' },
      { ...agency, key: 'b' },
    ]);
    expect(r.leaders.proceeds.tied).toEqual(['a', 'b']);
    expect(r.leaders.proceeds.key).toBe('a');   // stable: first given
  });

  it('keeps unpriceable sheets in the table and counts them', () => {
    const r = compareDebtOptions(coverageBound, [agency, { key: 'blank' }]);
    expect(r.options).toHaveLength(2);
    expect(r.pricedCount).toBe(1);
    expect(r.unpriceableCount).toBe(1);
    // A sheet nobody could price must not win an axis by being absent from it.
    for (const axis of AXES) expect(r.leaders[axis].key).toBe('agency');
  });

  it('counts incomplete deals separately from unpriceable sheets', () => {
    const blank = { ...coverageBound };
    delete blank.grossRevenue;
    const r = compareDebtOptions(blank, [agency, bank]);
    expect(r.incompleteCount).toBe(2);
    expect(r.unpriceableCount).toBe(0);
    expect(r.pricedCount).toBe(0);
    for (const axis of AXES) expect(r.leaders[axis]).toBeNull();
  });

  it('returns an empty comparison for an empty list', () => {
    const r = compareDebtOptions(coverageBound, []);
    expect(r.options).toEqual([]);
    expect(r.pricedCount).toBe(0);
    expect(r.agreement).toBe(false);
    expect(r.trivial).toBe(true);
  });
});

describe('describeOption', () => {
  it('leads with the binding constraint, not the loan amount', () => {
    const o = priceTermSheet(coverageBound, agency);
    expect(describeOption(o)).toBe(`Agency: ${CONSTRAINT_LABEL.dscr}-bound`);
  });

  it('qualifies a floating quote in the same line', () => {
    const o = priceTermSheet(coverageBound, bridge);
    expect(describeOption(o)).toContain(NOT_MODELLED.FLOATING_RATE);
  });

  it('says why an unpriceable sheet was not priced', () => {
    const o = priceTermSheet(coverageBound, { key: 'blank' });
    expect(describeOption(o)).toBe(`blank: not priced — ${UNPRICEABLE.NO_RATE}, ${UNPRICEABLE.NO_TERM}`);
  });

  it('blames the deal, not the lender, when the deal is incomplete', () => {
    const blank = { ...coverageBound };
    delete blank.grossRevenue;
    expect(describeOption(priceTermSheet(blank, agency))).toBe('Agency: not priced — deal incomplete');
  });
});

/**
 * TWO EQUIVALENT MUTANTS, recorded rather than removed.
 *
 * Both were tested by applying them and running the whole suite, which passed
 * each time — so neither is killable today, and registering them in
 * scripts/mutation-check.py would make the harness fail for an honest reason.
 *
 * 1. `options.filter((o) => o.priced && Number.isFinite(o[field]))` — dropping
 *    the `o.priced` half changes nothing, because an unpriced option carries no
 *    loanAmount, equityRequired, leveredIRR or minDSCR at all: priceTermSheet
 *    returns early before those keys exist, so Number.isFinite already excludes
 *    it. The guard is kept because it states the intent at the point of reading
 *    rather than relying on the shape of an early return three functions away;
 *    if an unpriced option ever carried a zero instead of nothing, the absence
 *    of this guard would put it on the equity axis and let it WIN there.
 *
 * 2. `led.length > 0 && new Set(led).size === 1` — with no readable axis, `led`
 *    is empty and a set of size 0 already fails `=== 1`. Kept for the same
 *    reason: "one option leads everything" is a claim about options that exist,
 *    and an empty comparison agreeing with itself is the kind of vacuous truth
 *    this module is built to refuse.
 *
 * Both would become killable the moment an unpriced option gained a numeric
 * field, which is exactly the regression they are positioned against.
 */
