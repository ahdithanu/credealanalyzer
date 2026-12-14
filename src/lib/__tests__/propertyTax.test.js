import { describe, it, expect } from 'vitest';
import { runModel } from '../finance';

/**
 * THE CONVENTION, stated before the test that checks it (R2).
 *
 * The operating expense ratio is struck on GROSS POTENTIAL RENT, then scaled
 * for occupancy through a fixed/variable split:
 *
 *   opex = gross x ratio x ((1 - variableOpexShare) x houseOcc + variableOpexShare x occ)
 *
 * At stabilised occupancy, where the deal's vacancy equals the firm's house
 * vacancy, both terms are the same occupancy and the expression collapses to
 * `gross x ratio x occ` — which is algebraically identical to striking the
 * ratio on effective gross income. So the two candidate conventions give the
 * same answer at stabilisation and diverge only off it, during lease-up or on
 * in-place income. Both halves are asserted below.
 *
 * `houseOcc` comes from the FIRM default for the property type, not from the
 * deal, so the equality needs a type whose house vacancy matches the deal's.
 * Multifamily inherits the global 5%, which is why these use multifamily.
 */
const KNOWN = {
  propertyType: 'multifamily',
  constructionType: 'acquisition',
  location: 'Dallas, TX',
  purchasePrice: 1_000_000,
  constructionCost: 0,
  grossRevenue: 100_000,
  vacancyRate: 5,
  operatingExpenseRatio: 30,
  propertyTaxAnnual: 12_000,
  expenseRecoveryRate: 0,
  downPayment: 30,
  interestRate: 7,
  loanTerm: 30,
  exitCapRate: 5.6,
  holdPeriod: 5,
  assumptions: { rentGrowth: 0, expenseGrowth: 0, assessmentGrowth: 0 },
};

describe('R2 — known answer, on the stated convention', () => {
  const r = runModel(KNOWN);
  const m = r.months[0];

  it('has nothing else in the way of the hand calculation', () => {
    // Stated so the arithmetic below is known to be complete, not just equal.
    expect(m.reserve).toBe(0);
    expect(m.recoveries).toBe(0);
    expect(m.occ).toBeCloseTo(0.95, 10);
  });

  it('strikes the ratio on gross potential rent, occupancy-scaled', () => {
    // 100,000 x 0.30 x 0.95 = 28,500
    expect(m.opex * 12).toBeCloseTo(28_500, 6);
  });

  it('charges the stated bill', () => {
    expect(m.tax * 12).toBeCloseTo(12_000, 6);
  });

  it('nets NOI to 54,500', () => {
    // EGI 95,000 - opex 28,500 - tax 12,000 = 54,500.
    expect(m.egi * 12).toBeCloseTo(95_000, 6);
    expect(m.noi * 12).toBeCloseTo(54_500, 6);
  });

  it('agrees with ratio-on-EGI at stabilisation', () => {
    // gross x ratio x occ === (gross x occ) x ratio. The same number by two
    // routes, which is why the UI can label the input either way at
    // stabilisation and still be right.
    expect(m.opex * 12).toBeCloseTo(95_000 * 0.30, 6);
  });

  it('diverges from ratio-on-EGI off stabilisation', () => {
    // The claim above is NOT general. At 50% occupancy the fixed component is
    // still budgeted at house occupancy, so the asset does not get half as
    // cheap to run: ratio-on-EGI would say 15,000, the engine says more.
    const leasingUp = runModel({ ...KNOWN, leaseUpMonths: 24, inPlaceRevenue: 0 });
    const half = leasingUp.months.find((x) => Math.abs(x.occ - 0.475) < 0.02);
    expect(half).toBeDefined();
    expect(half.opex * 12).toBeGreaterThan(100_000 * 0.475 * 0.30);
  });
});

describe('R3 — tax moves DSCR, by the amount it should', () => {
  const pompano = {
    propertyType: 'multifamily',
    constructionType: 'acquisition',
    location: 'Pompano Beach, FL',
    purchasePrice: 4_500_000,
    constructionCost: 0,
    units: 20,
    grossRevenue: 397_200,
    operatingExpenseRatio: 18.4,
    downPayment: 30,
    interestRate: 7,
    loanTerm: 30,
    exitCapRate: 5.6,
    holdPeriod: 5,
    assumptions: { rentGrowth: 0, expenseGrowth: 0, assessmentGrowth: 0 },
  };
  const untaxed = runModel({ ...pompano, propertyTaxAnnual: 0 });
  const taxed = runModel({ ...pompano, propertyTaxAnnual: 63_687 });

  it('lowers DSCR when the bill is charged', () => {
    expect(taxed.operating.stabilizedDSCR).toBeLessThan(untaxed.operating.stabilizedDSCR);
  });

  it('lowers it by exactly the bill over debt service', () => {
    // Debt service does not move: the loan is sized off cost, and a tax bill
    // is not a cost of acquisition. So the whole difference is the bill.
    expect(taxed.operating.stabilizedDebtService)
      .toBeCloseTo(untaxed.operating.stabilizedDebtService, 6);
    const delta = untaxed.operating.stabilizedDSCR - taxed.operating.stabilizedDSCR;
    expect(delta).toBeCloseTo(63_687 / taxed.operating.stabilizedDebtService, 6);
  });

  it('raises break-even occupancy', () => {
    expect(taxed.operating.breakEvenOccupancy)
      .toBeGreaterThan(untaxed.operating.breakEvenOccupancy);
  });

  it('lowers the going-in cap rate', () => {
    expect(taxed.operating.goingInCapRate).toBeLessThan(untaxed.operating.goingInCapRate);
  });
});

describe('P2 — how the bill may be stated', () => {
  const base = { ...KNOWN, propertyTaxAnnual: undefined, propertyTaxRate: 2 };

  it('takes a stated dollar bill over the rate', () => {
    const r = runModel({ ...base, propertyTaxAnnual: 5_000 });
    expect(r.months[0].tax * 12).toBeCloseTo(5_000, 6);
  });

  it('strikes the rate on the purchase price when nothing else is said', () => {
    // Total project cost, which on a zero-works acquisition is the price.
    expect(runModel(base).months[0].tax * 12).toBeCloseTo(1_000_000 * 0.02, 6);
  });

  it('strikes the rate on a stated assessed value instead', () => {
    const r = runModel({ ...base, assessedValue: 600_000 });
    expect(r.months[0].tax * 12).toBeCloseTo(600_000 * 0.02, 6);
  });

  it('escalates whichever was stated', () => {
    const r = runModel({ ...base, propertyTaxAnnual: 10_000, assumptions: { assessmentGrowth: 0.05 } });
    const yearTwo = r.months[12].tax * 12;
    expect(yearTwo).toBeCloseTo(10_000 * 1.05, 6);
  });

  it('flags a non-reassessing deal that supplied no basis', () => {
    // The carried-over assessment is a fact about the seller. Striking the rate
    // on the price instead gives an upper bound, not the bill, and saying so is
    // the difference between an estimate and a claim.
    expect(runModel({ ...base, reassessOnSale: false }).operating.propertyTaxBasisUnknown)
      .toBe(true);
  });

  it.each([
    ['a stated bill', { propertyTaxAnnual: 9_000 }],
    ['a stated assessed value', { assessedValue: 500_000 }],
  ])('does not flag a non-reassessing deal that supplied %s', (_label, extra) => {
    expect(runModel({ ...base, reassessOnSale: false, ...extra }).operating.propertyTaxBasisUnknown)
      .toBe(false);
  });

  it('does not flag the ordinary reassessing case', () => {
    expect(runModel(base).operating.propertyTaxBasisUnknown).toBe(false);
  });
});

describe('P2 — the total expense load is reported beside the ex-tax ratio', () => {
  const r = runModel(KNOWN);

  it('reports the stabilised bill', () => {
    expect(r.operating.stabilizedPropertyTax).toBeCloseTo(12_000, 6);
  });

  it('reports a load above the ratio that was keyed', () => {
    // The input says 30%. The real load is 42%, and a reader taking the input
    // for the whole load understates outgoings by the entire tax bill.
    //
    // Struck at FULL occupancy, because the keyed ratio is: putting an
    // occupancy-scaled 40.5% beside a full-occupancy 30% would compare two
    // different quantities and understate the gap the figure exists to show.
    expect(r.operating.effectiveExpenseRatio).toBeCloseTo((30_000 + 12_000) / 100_000, 6);
    expect(r.operating.effectiveExpenseRatio).toBeGreaterThan(0.30);
  });

  it('reports null rather than zero when there is no revenue to strike it on', () => {
    const r2 = runModel({ ...KNOWN, grossRevenue: 0 });
    expect(r2.operating.effectiveExpenseRatio).toBeNull();
  });
});
