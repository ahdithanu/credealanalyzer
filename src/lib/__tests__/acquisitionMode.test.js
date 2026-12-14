import { describe, it, expect } from 'vitest';
import { runModel, STABILISED_WORKS_THRESHOLD } from '../finance';

/**
 * A stabilised building bought with no works. Before the schedule was chosen by
 * the works budget, this deal was given a 12-month construction period, a
 * lease-up ramp from zero occupancy and an interest reserve — so total cost
 * came out above the purchase price and the going-in cap read n/a on an asset
 * bought for its in-place income.
 */
const standing = {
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
};

describe('R1 — acquisition with zero hard costs', () => {
  const r = runModel(standing);

  it('runs no construction period', () => {
    expect(r.timeline.constructionMonths).toBe(0);
  });

  it('runs no lease-up', () => {
    // An asset that is already let does not lease up. A zero here also starts
    // the operating schedule at stabilised occupancy, so initialOccupancy does
    // not have to be set separately.
    expect(r.timeline.leaseUpMonths).toBe(0);
    expect(r.months[0].occ).toBeCloseTo(r.operating.stabilizedOccupancy, 10);
  });

  it('carries no interest reserve in uses', () => {
    expect(r.budget.capitalizedInterest).toBe(0);
    const reserve = r.budget.lines.find((l) => l.key === 'interestReserve');
    expect(reserve?.amount ?? 0).toBe(0);
  });

  it('totals cost at the price plus closing costs, and no more', () => {
    // The specific symptom: total development cost above the purchase price on
    // a deal with nothing to develop.
    expect(r.budget.totalProjectCost).toBeCloseTo(standing.purchasePrice, 6);
  });

  it('computes a going-in cap rate from in-place income', () => {
    expect(r.operating.goingInCapUnavailable).toBeNull();
    expect(r.operating.goingInCapRate).toBeGreaterThan(0);
    // Struck on the purchase price, as a property-level yield.
    expect(r.operating.goingInCapRate)
      .toBeCloseTo(r.operating.goingInNOI / standing.purchasePrice, 10);
  });

  it('reports which schedule it chose', () => {
    expect(r.timeline.mode).toBe('stabilised-acquisition');
  });

  it('never reports less equity at risk than it called', () => {
    // This asset earns from month 0, so the month-0 income used to net against
    // the closing cheque and report a peak BELOW the equity commitment.
    expect(r.returns.peakEquity).toBeGreaterThanOrEqual(r.financing.equityCommitment - 1e-6);
  });
});

describe('the works budget chooses the schedule, not the label', () => {
  const withWorks = (constructionCost) => runModel({ ...standing, constructionCost });

  it('treats a real renovation budget as a repositioning', () => {
    const r = withWorks(standing.purchasePrice * 0.25);
    expect(r.timeline.mode).toBe('repositioning');
    expect(r.timeline.constructionMonths).toBeGreaterThan(0);
    expect(r.timeline.leaseUpMonths).toBeGreaterThan(0);
  });

  it.each([
    ['just below the threshold', STABILISED_WORKS_THRESHOLD * 0.9, 'stabilised-acquisition'],
    ['just above the threshold', STABILISED_WORKS_THRESHOLD * 1.1, 'repositioning'],
  ])('%s is a %s', (_label, share, mode) => {
    // The cliff, asserted from both sides on purpose. It is reported on
    // timeline.mode precisely so that a reader who disagrees can see it.
    expect(withWorks(standing.purchasePrice * share).timeline.mode).toBe(mode);
  });

  it('counts FF&E as works', () => {
    const r = runModel({ ...standing, ffe: standing.purchasePrice * 0.1 });
    expect(r.timeline.mode).toBe('repositioning');
  });

  it('leaves ground-up alone', () => {
    const r = runModel({ ...standing, constructionType: 'groundUp', constructionCost: 5_000_000 });
    expect(r.timeline.mode).toBe('development');
    expect(r.operating.goingInCapUnavailable).toBe('ground-up');
  });
});

describe('explicit inputs outrank the mode defaults', () => {
  it('honours a keyed construction period on a zero-works acquisition', () => {
    expect(runModel({ ...standing, constructionMonths: 9 }).timeline.constructionMonths).toBe(9);
  });

  it('honours a keyed lease-up on a zero-works acquisition', () => {
    // P1 asked for the renovation timeline to be an input rather than a fixed
    // 12 + 15. Both halves are now inputs.
    expect(runModel({ ...standing, leaseUpMonths: 6 }).timeline.leaseUpMonths).toBe(6);
  });

  it('does not invent income for an acquisition bought vacant', () => {
    // An explicit zero is a statement about the asset and must survive. The
    // engine's own assumption default cannot express it, because that default
    // is itself zero — which is why the raw input is consulted.
    const r = runModel({ ...standing, inPlaceRevenue: 0 });
    expect(r.operating.goingInNOI).toBeLessThan(0); // tax and fixed opex, no rent
    expect(r.operating.goingInCapUnavailable).toBe('no-in-place-income');
  });

  it('honours an in-place figure below the stabilised one', () => {
    const r = runModel({ ...standing, inPlaceRevenue: 200_000 });
    expect(r.operating.goingInNOI)
      .toBeLessThan(runModel(standing).operating.goingInNOI);
  });
});

describe('what the old schedule was doing to these deals', () => {
  it('no longer prices the asset above what it costs to buy', () => {
    // Reproducing the old behaviour takes BOTH halves of it: a construction
    // period AND no in-place income. With income underwritten from day one the
    // asset services its own interest, so a construction period alone no
    // longer capitalises any — which is itself part of the fix.
    const asDevelopment = runModel({
      ...standing, constructionMonths: 12, leaseUpMonths: 15, inPlaceRevenue: 0,
    });
    expect(asDevelopment.budget.capitalizedInterest).toBeGreaterThan(0);
    expect(asDevelopment.budget.totalProjectCost).toBeGreaterThan(standing.purchasePrice);
    expect(runModel(standing).budget.totalProjectCost)
      .toBeLessThan(asDevelopment.budget.totalProjectCost);
  });

  it('reads a going-in cap where the development schedule reported none', () => {
    const asDevelopment = runModel({
      ...standing, constructionMonths: 12, leaseUpMonths: 15, inPlaceRevenue: 0,
    });
    expect(asDevelopment.operating.goingInCapUnavailable).toBe('no-in-place-income');
    expect(runModel(standing).operating.goingInCapUnavailable).toBeNull();
  });
});
