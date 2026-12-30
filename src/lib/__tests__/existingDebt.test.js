import { describe, it, expect } from 'vitest';
import {
  assessExistingDebt, balanceAfter, monthsBetween, URGENCY,
} from '../existingDebt';

/**
 * The cases are the ones from the seminar distillation, with their figures, so
 * that a change in the urgency rules shows up against deals somebody actually
 * described rather than against numbers invented to make the rules pass.
 */
const ASOF = new Date('2026-12-21T00:00:00Z');
const MARKET_RATE = 7.5;

describe('the Hollywood check — a seller with no reason to move', () => {
  // 13 units, refinanced 2022 at 5.11% on a 30-year, balance ~$1.15M,
  // NOI ~$172-175K. "This loan has no urgency... you're wasting your time."
  const hollywood = {
    existingDebt: {
      balance: 1_150_000,
      rate: 5.11,
      rateType: 'fixed',
      maturityDate: '2052-06-01',
      amortizationYears: 26, // remaining, not the original 30
    },
    asOf: ASOF,
    currentRate: MARKET_RATE,
    stabilizedNOI: 173_000,
  };

  it('reports no urgency', () => {
    expect(assessExistingDebt(hollywood).urgency).toBe(URGENCY.NONE);
  });

  it('says why, in terms a caller can repeat', () => {
    const { reasons } = assessExistingDebt(hollywood);
    expect(reasons.join(' ')).toMatch(/no reason to move/);
  });

  it('still reports the rate gap without treating it as urgency', () => {
    // 5.11% against 7.5% is a real gap and tells you nothing on its own: the
    // loan is not due for twenty-five years.
    expect(assessExistingDebt(hollywood).rateGapBps).toBe(239);
    expect(assessExistingDebt(hollywood).urgency).toBe(URGENCY.NONE);
  });
});

describe('the maturity wall — a 2021 loan landing in a 7.5% market', () => {
  // "2021 5-year loans at under 4% now refinancing near 7.5%."
  const maturing = {
    existingDebt: {
      balance: 2_000_000,
      rate: 3.75,
      rateType: 'fixed',
      originationDate: '2021-09-01',
      termYears: 5,
      amortizationYears: 25,
    },
    asOf: ASOF,
    currentRate: MARKET_RATE,
    stabilizedNOI: 150_000,
  };

  it('is high urgency', () => {
    expect(assessExistingDebt(maturing).urgency).toBe(URGENCY.HIGH);
  });

  it('derives the maturity from origination and term when no date is given', () => {
    const r = assessExistingDebt(maturing);
    expect(r.monthsToMaturity).not.toBeNull();
    expect(r.reasons.join(' ')).toMatch(/derived from origination/);
  });

  it('finds the refinance unsupportable out of the asset', () => {
    const r = assessExistingDebt(maturing);
    expect(r.refinanceSupportable).toBe(false);
    expect(r.refinanceDSCR).toBeLessThan(1.25);
    expect(r.reasons.join(' ')).toMatch(/below the 1.25x covenant/);
  });

  it('reports the balance still owed at maturity', () => {
    // Already past maturity on this as-of date, so nothing amortises further.
    expect(assessExistingDebt(maturing).balanceAtMaturity).toBeGreaterThan(0);
  });
});

describe('the San Antonio builder — floating rate on an unfilled building', () => {
  // 2- and 4-unit projects at 12%, about $96K/yr on an empty building.
  const builder = {
    existingDebt: { balance: 800_000, rate: 12, rateType: 'variable', amortizationYears: 20 },
    asOf: ASOF,
    currentRate: MARKET_RATE,
    stabilizedNOI: 60_000,
  };

  it('is high urgency with no maturity date at all', () => {
    const r = assessExistingDebt(builder);
    expect(r.urgency).toBe(URGENCY.HIGH);
    expect(r.monthsToMaturity).toBeNull();
  });

  it('names the floating rate as the cause', () => {
    expect(assessExistingDebt(builder).reasons.join(' ')).toMatch(/Floating rate/);
  });
});

describe('owned free and clear is a finding, not a quiet pass', () => {
  const r = assessExistingDebt({ existingDebt: { balance: 0 }, asOf: ASOF });

  it('is flagged in its own right', () => {
    expect(r.freeAndClear).toBe(true);
  });

  it('names the seller-financing opening', () => {
    // Burying this among the low-urgency deals loses the one conversation it
    // is the precondition for.
    expect(r.reasons.join(' ')).toMatch(/seller financing/);
  });
});

describe('absence of data is not absence of urgency', () => {
  it.each([
    ['no debt object at all', {}],
    ['an explicit null', { existingDebt: null }],
    ['a balance that was never keyed', { existingDebt: { rate: 5 } }],
  ])('%s reads unknown, never none', (_label, opts) => {
    const r = assessExistingDebt({ ...opts, asOf: ASOF });
    expect(r.urgency).toBe(URGENCY.UNKNOWN);
    expect(r.urgency).not.toBe(URGENCY.NONE);
  });

  it('says it did not assess rather than implying it found nothing', () => {
    expect(assessExistingDebt({}).reasons.join(' ')).toMatch(/not assessed/);
  });

  it('does not invent a refinance test without a market rate or an NOI', () => {
    const r = assessExistingDebt({
      existingDebt: { balance: 1_000_000, rate: 5, maturityDate: '2030-01-01' },
      asOf: ASOF,
    });
    expect(r.refinanceDSCR).toBeNull();
    expect(r.refinanceSupportable).toBeNull();
  });
});

describe('the horizon between watch and high', () => {
  const at = (maturityDate) => assessExistingDebt({
    existingDebt: { balance: 1_000_000, rate: 4, rateType: 'fixed', maturityDate, amortizationYears: 25 },
    asOf: ASOF,
    currentRate: MARKET_RATE,
    stabilizedNOI: 400_000, // comfortably refinanceable, so maturity alone decides
  });

  it.each([
    ['six months out', '2027-06-21', URGENCY.HIGH],
    ['two years out', '2028-12-21', URGENCY.WATCH],
    ['ten years out', '2036-12-21', URGENCY.NONE],
  ])('%s is %s', (_label, date, expected) => {
    expect(at(date).urgency).toBe(expected);
  });

  it('has no refinance risk when the loan amortises fully by its maturity', () => {
    // Nothing is owed at maturity, so there is nothing to refinance and the
    // distant maturity governs. Found by a test whose premise was wrong.
    const r = assessExistingDebt({
      existingDebt: {
        balance: 3_000_000, rate: 3.5, rateType: 'fixed',
        maturityDate: '2036-12-21', amortizationYears: 10,
      },
      asOf: ASOF, currentRate: MARKET_RATE, stabilizedNOI: 80_000,
    });
    expect(r.balanceAtMaturity).toBeCloseTo(0, 2);
    expect(r.refinanceSupportable).toBeNull();
    expect(r.urgency).toBe(URGENCY.NONE);
  });

  it('lets an unsupportable refinance outrank a distant maturity', () => {
    // The loan is not due for a decade, but if the asset cannot carry it at
    // today's rate the seller's position is weak whenever they do move.
    const r = assessExistingDebt({
      existingDebt: {
        // A balloon: 30-year amortisation behind a 10-year maturity, which is
        // the structure that creates refinance risk. A loan whose amortisation
        // ENDS at its maturity retires itself and has no refinance to fail —
        // correctly, and asserted separately below.
        balance: 3_000_000, rate: 3.5, rateType: 'fixed',
        maturityDate: '2036-12-21', amortizationYears: 30,
      },
      asOf: ASOF, currentRate: MARKET_RATE, stabilizedNOI: 80_000,
    });
    expect(r.urgency).toBe(URGENCY.HIGH);
  });
});

/**
 * AN EQUIVALENT MUTANT, recorded rather than removed.
 *
 * Replacing the `causes.reduce(...worst...)` with `causes[0]` passes every
 * test here, and no test can currently kill it. The reason is the push order:
 * the two HIGH causes (an unsupportable refinance, a floating rate) are pushed
 * before the maturity block, and maturity is the only source of WATCH or NONE.
 * So whenever a HIGH exists it is already first, and "first" and "worst" name
 * the same element.
 *
 * The reduce is kept because that is a property of the current ordering and
 * not of the rule. Adding any cause below the maturity block that is worse
 * than NONE — a tax-delinquency signal, say, or a lender-specific flag — would
 * make `causes[0]` wrong immediately and silently. The reduce costs one line
 * and removes a trap; the surviving mutant is the evidence that the trap is
 * currently unsprung, not that the line is dead.
 *
 * To kill it, give this module a non-HIGH cause that is pushed before the
 * maturity block, then assert a case carrying both it and a HIGH.
 */
describe('balance arithmetic', () => {
  it('amortises a loan down', () => {
    const after = balanceAfter({
      balance: 1_000_000, annualRate: 6, amortizationYears: 30, months: 60,
    });
    expect(after).toBeLessThan(1_000_000);
    expect(after).toBeGreaterThan(900_000); // early payments are mostly interest
  });

  it('retires it exactly at the end of its term', () => {
    expect(balanceAfter({
      balance: 1_000_000, annualRate: 6, amortizationYears: 30, months: 360,
    })).toBeCloseTo(0, 2);
  });

  it('leaves an interest-only loan at full principal', () => {
    // The case that matters: an IO loan maturing into a higher-rate market has
    // the whole original principal to refinance, not a paid-down balance.
    expect(balanceAfter({
      balance: 1_000_000, annualRate: 6, amortizationYears: 30, months: 60, interestOnly: true,
    })).toBe(1_000_000);
  });

  it('never returns a negative balance', () => {
    expect(balanceAfter({
      balance: 100_000, annualRate: 6, amortizationYears: 5, months: 600,
    })).toBe(0);
  });
});

describe('month arithmetic', () => {
  it.each([
    ['a whole year', '2026-01-01', '2027-01-01', 12],
    ['same month', '2026-01-01', '2026-01-31', 0],
    ['a day short of a month', '2026-01-15', '2026-02-14', 0],
    ['exactly a month', '2026-01-15', '2026-02-15', 1],
    ['a past date', '2026-06-01', '2026-01-01', -5],
  ])('%s', (_label, from, to, expected) => {
    expect(monthsBetween(from, to)).toBe(expected);
  });

  it('returns null for an unreadable date rather than NaN months', () => {
    expect(monthsBetween('not a date', '2026-01-01')).toBeNull();
  });
});
