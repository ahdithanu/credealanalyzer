import { describe, it, expect } from 'vitest';
import { evaluate, measure, SMALL_MULTIFAMILY_BOX } from '../buyBox';
import { assessExistingDebt } from '../existingDebt';

const BOX = SMALL_MULTIFAMILY_BOX.key;
const ASOF = new Date('2026-12-21T00:00:00Z');

/**
 * A deal that fits the small-multifamily box on every graded criterion.
 *
 * `replacementCostPerUnit` and a revenue are here because rule 5 and the 1%
 * rule are graded criteria too: $120,000 a door against $150,000 to rebuild,
 * and $1,250 a month against that price, which is 1.04%. Without them this
 * fixture reads `incomplete` — correctly, since a rule nobody has the input
 * for has not been tested — and every test whose subject is something else
 * would be asserting against the wrong verdict.
 */
const fitting = {
  propertyType: 'multifamily',
  units: 20,
  purchasePrice: 2_400_000,
  yearBuilt: 1995,
  vacancyRate: 8,
  replacementCostPerUnit: 150_000,
  grossRevenue: 300_000,
};

const urgencyOf = (r) => r.results.find((x) => x.key === 'sellerUrgency');

describe('seller urgency reaches the buy box', () => {
  it('reads an assessment carried on the deal', () => {
    const debtAssessment = assessExistingDebt({
      existingDebt: { balance: 1_500_000, rate: 3.75, rateType: 'fixed', maturityDate: '2027-03-01', amortizationYears: 25 },
      asOf: ASOF, currentRate: 7.5, stabilizedNOI: 180_000,
    });
    expect(urgencyOf(evaluate({ ...fitting, debtAssessment }, BOX)).value).toBe('high');
  });

  it('reads one passed through options instead', () => {
    const debt = assessExistingDebt({ existingDebt: { balance: 0 }, asOf: ASOF });
    expect(measure(fitting, { debt }).sellerUrgency).toBe('none');
  });

  it('renders the Hollywood case in words a reader can act on', () => {
    // 13 units refinanced in 2022 at 5.11% on a 30-year: no reason to move.
    const debtAssessment = assessExistingDebt({
      existingDebt: { balance: 1_150_000, rate: 5.11, rateType: 'fixed', maturityDate: '2052-06-01', amortizationYears: 26 },
      asOf: ASOF, currentRate: 7.5, stabilizedNOI: 173_000,
    });
    const cell = urgencyOf(evaluate({ ...fitting, debtAssessment }, BOX));
    expect(cell.value).toBe('none');
    expect(cell.display).toMatch(/no reason to move/);
  });
});

describe('it is reported, not graded', () => {
  const withDebt = (urgency) => evaluate({ ...fitting, debtAssessment: { urgency } }, BOX);

  it('carries the reported status', () => {
    expect(urgencyOf(withDebt('high')).status).toBe('reported');
  });

  it.each([['high'], ['watch'], ['none'], ['unknown']])(
    'leaves the verdict alone whatever it says (%s)', (urgency) => {
      // The buy box asks whether the ASSET fits. A seller with no reason to
      // move is a reason not to spend the afternoon, not a reason the building
      // is wrong, and the two answers must not collapse into one verdict.
      expect(withDebt(urgency).verdict).toBe('pass');
    },
  );

  it('does not move the passed, failed or unknown counts', () => {
    const without = evaluate(fitting, BOX);
    const with_ = withDebt('high');
    expect(with_.passed).toBe(without.passed);
    expect(with_.failed).toBe(without.failed);
    expect(with_.unknown).toBe(without.unknown);
  });

  it('is not listed among the criteria to go and measure', () => {
    // `missing` is the keying queue. A reported fact does not belong in it.
    expect(evaluate(fitting, BOX).missing).not.toContain('sellerUrgency');
  });
});

describe('it degrades honestly when nobody assessed the loan', () => {
  it('reads null when the deal carries no debt at all', () => {
    expect(measure(fitting).sellerUrgency).toBeNull();
  });

  it('reads null when raw loan terms were keyed but never assessed', () => {
    // The trap this pins: `existingDebt` present, `debtAssessment` absent,
    // because the caller never ran it. That must not read as a comfortable
    // seller — the screening tier cannot compute the assessment itself, so
    // unmeasured is the only honest answer.
    const raw = { ...fitting, existingDebt: { balance: 1_000_000, rate: 4 } };
    expect(measure(raw).sellerUrgency).toBeNull();
    expect(urgencyOf(evaluate(raw, BOX)).display).toBeNull();
  });

  it('shows an assessed-but-unknown seller differently from an unassessed one', () => {
    // assessExistingDebt returns `unknown` when it looked and had nothing to
    // go on. That is a measured answer and prints as one; a deal nobody ran it
    // on prints as a blank. Collapsing them would hide which deals still need
    // the county record pulled.
    const assessed = evaluate({ ...fitting, debtAssessment: assessExistingDebt({}) }, BOX);
    expect(urgencyOf(assessed).value).toBe('unknown');
    expect(urgencyOf(assessed).display).toBe('Not assessed');
    expect(urgencyOf(evaluate(fitting, BOX)).display).toBeNull();
  });
});

describe('maturity travels with it', () => {
  it('reports months to maturity off the same assessment', () => {
    const debtAssessment = assessExistingDebt({
      existingDebt: { balance: 1_000_000, rate: 4, rateType: 'fixed', maturityDate: '2028-12-21', amortizationYears: 25 },
      asOf: ASOF,
    });
    expect(measure(fitting, { debt: debtAssessment }).monthsToMaturity).toBe(24);
  });

  it('is null when the assessment could not date the maturity', () => {
    const debt = assessExistingDebt({ existingDebt: { balance: 500_000, rate: 9, rateType: 'variable' }, asOf: ASOF });
    expect(measure(fitting, { debt }).monthsToMaturity).toBeNull();
  });
});

/**
 * The wiring that was missing.
 *
 * buyBox.js reads `deal.debtAssessment ?? debt` and NOTHING in the app wrote
 * either, so this criterion reported "not assessed" on every deal in the
 * pipeline — including ones whose loan terms were keyed in. buyBox.js cannot
 * assess the loan itself: scripts/buybox.mjs loads it under plain Node with no
 * build step, which is why the field exists as an injection point at all.
 * buyBoxView.screenDeal is the layer that has both.
 */
describe('screenDeal assesses the loan on the deal', () => {
  const dealWith = (over = {}) => ({
    ...fitting,
    name: 'Keyed loan',
    constructionType: 'acquisition',
    location: 'Houston, TX',
    buildingSize: 18_000,
    grossRevenue: 420_000,
    operatingExpenseRatio: 40,
    downPayment: 30,
    interestRate: 6.5,
    loanTerm: 30,
    exitCapRate: 6,
    holdPeriod: 5,
    ...over,
  });

  const LOAN = {
    balance: 1_800_000, rate: 3.4, rateType: 'fixed',
    maturityDate: '2027-09-01', amortizationYears: 30,
  };

  it('reports an urgency derived from deal.existingDebt', async () => {
    const { screenDeal } = await import('../buyBoxView.js');
    const screened = screenDeal(dealWith({ existingDebt: LOAN }), { asOf: ASOF });
    const row = urgencyOf(screened);
    expect(row).toBeTruthy();
    expect(row.display).not.toBe(null);
    // Not the "nobody looked" reading, which is what it said before.
    expect(screened.results.find((x) => x.key === 'sellerUrgency').display)
      .not.toMatch(/not assessed/i);
  });

  it('still reads an assessment carried on the deal in preference', async () => {
    const { screenDeal } = await import('../buyBoxView.js');
    const carried = assessExistingDebt({ existingDebt: { balance: 0 }, asOf: ASOF });
    const screened = screenDeal(
      dealWith({ existingDebt: LOAN, debtAssessment: carried }),
      { asOf: ASOF },
    );
    // Free and clear, from the carried assessment — not the balloon on the deal.
    expect(urgencyOf(screened).display).toMatch(/none/i);
  });

  it('lets a caller override both', async () => {
    const { screenDeal } = await import('../buyBoxView.js');
    const injected = assessExistingDebt({ existingDebt: { balance: 0 }, asOf: ASOF });
    const screened = screenDeal(dealWith({ existingDebt: LOAN }), { asOf: ASOF, debt: injected });
    expect(urgencyOf(screened).display).toMatch(/none/i);
  });

  it('leaves a deal with no loan terms exactly as it was', async () => {
    const { screenDeal } = await import('../buyBoxView.js');
    const screened = screenDeal(dealWith(), { asOf: ASOF });
    // No loan terms, so the criterion measures nothing and its display is null,
    // which every surface renders as an explicit absence. What matters is that
    // it is NOT 'none': absence of data is not absence of urgency, and the two
    // are opposite conclusions.
    expect(urgencyOf(screened).display).toBeNull();
    expect(screened.measured.sellerUrgency).toBeNull();
  });

  it('does not change the verdict, because urgency is reported and not graded', async () => {
    const { screenDeal } = await import('../buyBoxView.js');
    const without = screenDeal(dealWith(), { asOf: ASOF });
    const withLoan = screenDeal(dealWith({ existingDebt: LOAN }), { asOf: ASOF });
    expect(withLoan.verdict).toBe(without.verdict);
    expect(withLoan.passed).toBe(without.passed);
    expect(withLoan.failed).toBe(without.failed);
  });
});
