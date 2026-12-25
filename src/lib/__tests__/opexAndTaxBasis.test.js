import { describe, it, expect } from 'vitest';
import { runModel, DEFAULT_ASSUMPTIONS } from '../finance.js';

/**
 * Two conventions the engine used to apply silently, both found by running ten
 * real prospects against the sponsor's own figures.
 *
 * 1. OPEX BASIS. `variableOpexShare` adjusts operating expense for occupancy,
 *    which is right for a figure budgeted at full occupancy and wrong for a
 *    trailing actual — a T-12 expense already happened, at the occupancy the
 *    building actually ran. Ten deals underwritten off T-12s came out 1–4%
 *    above the sponsor's NOI, in the same direction on every one.
 *
 * 2. TAX STATUS. A property tax RATE of zero produced a tax of zero and no
 *    comment. Correct for a jurisdiction that levies none; badly wrong for the
 *    case it is actually used for — a listing whose expenses are quoted with
 *    tax bundled inside them and not broken out.
 */

/**
 * A stabilised acquisition with a keyed in-place revenue: a T-12 underwriting.
 *
 * SYNTHETIC, with round numbers chosen to put occupancy far below the firm's
 * house assumption — that gap is what the two conventions disagree about, and
 * a deal let at the house rate cannot tell them apart. Deliberately not taken
 * from any real prospect: a client's deal economics do not belong in a
 * repository, and the first draft of this file carried a live one's price,
 * revenue, vacancy and expense ratio before that was caught.
 */
const T12 = {
  id: 1,
  name: 'Trailing twelve',
  propertyType: 'multifamily',
  constructionType: 'acquisition',
  location: 'Columbus, OH',
  purchasePrice: 3_000_000,
  constructionCost: 0,
  units: 40,
  buildingSize: 0,
  grossRevenue: 600_000,
  vacancyRate: 40,              // 60% let, against a ~95% house occupancy
  operatingExpenseRatio: 30,
  propertyTaxRate: 2.5,
  downPayment: 30,
  interestRate: 7.5,
  loanTerm: 30,
  exitCapRate: 7,
  holdPeriod: 5,
  assumptions: { leaseUpMonths: 0, inPlaceRevenue: 360_000, rentGrowth: 0.02, expenseGrowth: 0.02 },
  waterfall: null,
};

/** The same asset with no in-place revenue keyed: a budgeted underwriting. */
const BUDGETED = (() => {
  const { assumptions, ...rest } = T12;
  const { inPlaceRevenue, ...keptAssumptions } = assumptions;
  return { ...rest, assumptions: keptAssumptions };
})();

describe('the opex basis', () => {
  it('reads a T-12 underwriting as an actual', () => {
    const m = runModel(T12);
    expect(m.operating.opexBasis).toBe('actual');
    expect(m.operating.expenseIsActual).toBe(true);
  });

  it('reads a deal with no in-place revenue as budgeted', () => {
    const m = runModel(BUDGETED);
    expect(m.operating.opexBasis).toBe('budgeted');
    expect(m.operating.expenseIsActual).toBe(false);
  });

  it('charges an actual expense WHOLE, not at the house occupancy', () => {
    /**
     * The correction that matters. The first attempt set `variableOpexShare` to
     * 0, which does not remove the occupancy adjustment — the formula is
     * `atFullOccupancy x ((1 - v) x houseOcc + v x occ)`, so a share of 0
     * leaves `houseOcc`, the FIRM's assumption, as the multiplier. On this
     * asset, 61% let against a 95% house occupancy, that moved NOI 14% the
     * wrong way. An actual is charged at 1.0.
     */
    // Read on the NOI, not on `stabilizedOutgoings`: that figure is struck at
    // FULL occupancy so the keyed ratio can be compared against it, which makes
    // it blind to this choice by design. The NOI is where the charge lands.
    const actual = runModel(T12);
    const budgeted = runModel({ ...T12, operatingExpenseIsActual: false });
    expect(actual.operating.goingInNOI).toBeLessThan(budgeted.operating.goingInNOI);
    // 60% let against a ~95% house occupancy: the old convention discounted
    // roughly a third of an expense that had already been paid.
    expect(budgeted.operating.goingInNOI - actual.operating.goingInNOI).toBeGreaterThan(20_000);
  });

  it('leaves the full-occupancy figures alone, which is what they are for', () => {
    // `stabilizedOutgoings` and `effectiveExpenseRatio` are struck at full
    // occupancy so the ratio keyed on the form can be read against them. Both
    // conventions must agree there, or the tile and the NOI would disagree.
    const actual = runModel(T12);
    const budgeted = runModel({ ...T12, operatingExpenseIsActual: false });
    expect(actual.operating.stabilizedOutgoings).toBe(budgeted.operating.stabilizedOutgoings);
    expect(actual.operating.effectiveExpenseRatio).toBe(budgeted.operating.effectiveExpenseRatio);
    expect(DEFAULT_ASSUMPTIONS.variableOpexShare).toBe(0.30);
  });

  it('lets a deal say outright which convention it wants', () => {
    const forced = runModel({ ...T12, operatingExpenseIsActual: false });
    expect(forced.operating.opexBasis).toBe('budgeted, stated');
    expect(forced.operating.expenseIsActual).toBe(false);

    const declared = runModel({ ...BUDGETED, operatingExpenseIsActual: true });
    expect(declared.operating.opexBasis).toBe('actual, stated');
    expect(declared.operating.expenseIsActual).toBe(true);
  });

  it('keeps a stated variableOpexShare meaningful on a budgeted deal', () => {
    const all = runModel({
      ...T12, operatingExpenseIsActual: false,
      assumptions: { ...T12.assumptions, variableOpexShare: 1 },
    });
    const none = runModel({
      ...T12, operatingExpenseIsActual: false,
      assumptions: { ...T12.assumptions, variableOpexShare: 0 },
    });
    expect(all.operating.goingInNOI).not.toBeCloseTo(none.operating.goingInNOI, 0);
  });

  it('moves the stabilised NOI the same way as the going-in one', () => {
    // Both paths, so a deal cannot report one convention on its in-place income
    // and another on its stabilised income.
    const actual = runModel(T12);
    const budgeted = runModel({ ...T12, operatingExpenseIsActual: false });
    expect(actual.operating.stabilizedNOI).toBeLessThan(budgeted.operating.stabilizedNOI);
  });
});

describe('what stands behind the tax figure', () => {
  const statusOf = (patch) => runModel({ ...T12, ...patch }).operating.propertyTaxStatus;

  it('names each of the five answers', () => {
    expect(statusOf({})).toBe('rate-on-cost');
    expect(statusOf({ propertyTaxAnnual: 65_000 })).toBe('billed');
    expect(statusOf({ assessedValue: 2_500_000 })).toBe('assessed');
    expect(statusOf({ propertyTaxInOpex: true })).toBe('in-opex');
    expect(statusOf({ propertyTaxRate: 0 })).toBe('unstated');
  });

  it('prefers a bill over everything else', () => {
    expect(statusOf({ propertyTaxAnnual: 65_000, assessedValue: 2_500_000 })).toBe('billed');
  });

  it('reads a zero rate as unstated rather than as no tax', () => {
    // THE BUG. A listing that bundles tax inside its claimed expenses is keyed
    // with `propertyTaxRate: 0`, because there is no other way to say it. The
    // engine then
    // reported an effective expense ratio equal to the keyed ratio, to the
    // decimal, with no warning — a confident figure that silently excluded the
    // single largest operating cost an American apartment building carries.
    const m = runModel({ ...T12, propertyTaxRate: 0 });
    expect(m.operating.propertyTaxStatus).toBe('unstated');
    expect(m.operating.stabilizedPropertyTax).toBe(0);
    // The figure is still computed — it is the READING of it that changes.
    expect(m.operating.effectiveExpenseRatio).toBeGreaterThan(0);
  });

  it('charges nothing when the ratio is carrying the tax, and says so', () => {
    const inOpex = runModel({ ...T12, propertyTaxInOpex: true });
    expect(inOpex.operating.stabilizedPropertyTax).toBe(0);
    expect(inOpex.operating.propertyTaxStatus).toBe('in-opex');
    // BOTH paths. The in-place schedule computes its tax separately from
    // taxAt(), and without the same gate it kept billing a tax the ratio was
    // already carrying — the stabilised NOI moved and the going-in NOI did not.
    const separate = runModel(T12);
    expect(inOpex.operating.goingInNOI).toBeGreaterThan(separate.operating.goingInNOI);
    expect(inOpex.operating.stabilizedNOI).toBeGreaterThan(separate.operating.stabilizedNOI);
  });

  it('does not let in-opex be overridden by a bill', () => {
    // A deal that states both is contradicting itself; the explicit flag wins
    // and the status says which, rather than quietly charging the bill.
    expect(statusOf({ propertyTaxInOpex: true, propertyTaxAnnual: 65_000 })).toBe('in-opex');
    expect(runModel({ ...T12, propertyTaxInOpex: true, propertyTaxAnnual: 65_000 })
      .operating.stabilizedPropertyTax).toBe(0);
  });

  it('leaves the basis-unknown flag answering its own question', () => {
    // 'unstated' is about the RATE; propertyTaxBasisUnknown is about carrying a
    // seller's assessment with no basis. They are different failures.
    const carried = runModel({ ...T12, reassessOnSale: false });
    expect(carried.operating.propertyTaxBasisUnknown).toBe(true);
    expect(carried.operating.propertyTaxStatus).toBe('rate-on-cost');
  });

  it('reports nothing on a model that never ran', () => {
    const blank = { ...T12 };
    delete blank.grossRevenue;
    const m = runModel(blank);
    expect(m.incomplete).toBe(true);
    expect(m.operating.propertyTaxStatus).toBeNull();
    expect(m.operating.opexBasis).toBeNull();
  });
});
