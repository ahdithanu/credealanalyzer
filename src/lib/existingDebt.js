/**
 * The seller's existing loan, and what it says about whether they have to sell.
 *
 * Nothing else in this app knows a seller's debt exists. The model underwrites
 * the loan the BUYER would place; the loan already on the asset is a fact about
 * the counterparty, and it is often the whole deal:
 *
 *   A 13-unit refinanced in 2022 at 5.11% on a 30-year has no reason to
 *   transact. Whatever the asking price says, that seller is not motivated,
 *   and underwriting the deal at all is time spent on a conversation that
 *   cannot close.
 *
 *   A 5-year loan written in 2021 under 4% and maturing into a 7.5% market is
 *   the opposite. The seller may not be able to refinance out of the asset's
 *   own income, and that is not a negotiating position they can hold.
 *
 * So this module answers one question — does this seller have to move? — and
 * shows the arithmetic it used, because the answer is only as good as the loan
 * terms it was given, and those usually come from a county record rather than
 * from the seller.
 *
 * It deliberately does NOT price the deal. The offer, the DSCR the buyer will
 * carry and the value are the model's job; this is the filter that runs before
 * anyone opens the model.
 */

import { amortizingPayment } from './finance';

/** Months from `from` to `to`, fractional months discarded. Null if either is unreadable. */
export function monthsBetween(from, to) {
  const a = from instanceof Date ? from : new Date(from);
  const b = to instanceof Date ? to : new Date(to);
  if (Number.isNaN(a.getTime()) || Number.isNaN(b.getTime())) return null;
  return (b.getUTCFullYear() - a.getUTCFullYear()) * 12
    + (b.getUTCMonth() - a.getUTCMonth())
    - (b.getUTCDate() < a.getUTCDate() ? 1 : 0);
}

/**
 * Loan balance after `months` of payments.
 *
 * `amortizationYears` is the REMAINING amortisation term measured from today,
 * not the original one. The payment is derived from the balance and that term,
 * which is correct only on that reading: a loan written in 2022 on a 30-year
 * schedule has 26 years left in 2026, and passing 30 would under-state the
 * payment and so over-state what is still owed at maturity — in the direction
 * of making a seller look MORE trapped than they are. County records give an
 * origination date and a term, so the caller usually has to do this
 * subtraction, and naming it here is cheaper than finding it in a number.
 *
 * Interest-only loans do not amortise, so the balance at maturity is the
 * balance today — which is the case that matters most here, because an
 * interest-only loan maturing into a higher-rate market has the full original
 * principal to refinance rather than a paid-down one.
 */
export function balanceAfter({ balance, annualRate, amortizationYears, months, interestOnly = false }) {
  if (!(balance > 0) || months <= 0) return Math.max(0, balance || 0);
  if (interestOnly || !(amortizationYears > 0)) return balance;

  const i = annualRate / 100 / 12;
  // amortizingPayment takes a DECIMAL rate — `annualRate / 12`, no /100 — and
  // every call site in finance.js divides by 100 on the way in. This module's
  // own inputs are percent, like every rate on a deal record, so the
  // conversion happens here at the boundary rather than being pushed onto
  // callers. Passing percent straight through produces a payment 100x too
  // large, which retires any loan in its first year and reports every seller
  // as owning free and clear.
  const payment = amortizingPayment(balance, annualRate / 100, amortizationYears);
  if (i === 0) return Math.max(0, balance - payment * months);

  const growth = (1 + i) ** months;
  return Math.max(0, balance * growth - payment * ((growth - 1) / i));
}

export const URGENCY = {
  /** No loan terms were supplied. NOT the same as "no urgency". */
  UNKNOWN: 'unknown',
  /** Long-dated fixed debt the asset can carry. The Hollywood case. */
  NONE: 'none',
  /** Maturity inside three years, or a rate gap that will bite at maturity. */
  WATCH: 'watch',
  /** Maturing within a year, floating, or unrefinanceable out of the asset. */
  HIGH: 'high',
};

/** Maturity horizons, in months. Three years is where a lender conversation starts. */
const IMMINENT_MONTHS = 12;
const HORIZON_MONTHS = 36;

/**
 * Assess the seller's position from their loan.
 *
 * @param {Object} opts
 * @param {Object} [opts.existingDebt]  {balance, rate, rateType, maturityDate,
 *                                      originationDate, termYears, amortizationYears,
 *                                      interestOnly}
 * @param {Date|string} [opts.asOf]     valuation date; defaults to now
 * @param {number} [opts.currentRate]   today's market rate, percent
 * @param {number} [opts.stabilizedNOI] the asset's NOI, for the refinance test
 * @param {number} [opts.minDSCR]       the covenant a refinance must clear
 */
export function assessExistingDebt({
  existingDebt,
  asOf = new Date(),
  currentRate = null,
  stabilizedNOI = null,
  minDSCR = 1.25,
} = {}) {
  const base = {
    urgency: URGENCY.UNKNOWN,
    freeAndClear: false,
    monthsToMaturity: null,
    rateGapBps: null,
    balanceAtMaturity: null,
    refinanceDSCR: null,
    refinanceSupportable: null,
    reasons: [],
  };

  // ABSENCE OF DEBT DATA IS NOT ABSENCE OF URGENCY. A deal with no loan terms
  // keyed in reads `unknown`, never `none`: "we did not look" and "we looked
  // and the seller is comfortable" are opposite conclusions, and collapsing
  // them would make an unresearched deal indistinguishable from a dead one.
  if (!existingDebt || typeof existingDebt !== 'object') {
    return { ...base, reasons: ['No loan terms supplied; seller position not assessed'] };
  }

  const {
    balance = null, rate = null, rateType = null,
    maturityDate = null, originationDate = null, termYears = null,
    amortizationYears = 30, interestOnly = false,
  } = existingDebt;

  // Owned free and clear is a FINDING, not a quiet pass. It carries no maturity
  // pressure at all, and it is the precondition for the seller-financing
  // conversation — so it is reported as its own state rather than as low
  // urgency, which would bury it among the deals not worth calling.
  if (balance === 0) {
    return {
      ...base,
      urgency: URGENCY.NONE,
      freeAndClear: true,
      reasons: ['Owned free and clear: no maturity pressure, and a candidate for seller financing'],
    };
  }

  if (!(balance > 0)) {
    return { ...base, reasons: ['Loan balance missing; seller position not assessed'] };
  }

  const reasons = [];

  // Maturity, stated or derived. A stated date always wins; origination plus a
  // term is the fallback, because a county record gives those two and rarely
  // the maturity itself.
  let monthsToMaturity = maturityDate ? monthsBetween(asOf, maturityDate) : null;
  if (monthsToMaturity === null && originationDate && termYears > 0) {
    const origin = new Date(originationDate);
    if (!Number.isNaN(origin.getTime())) {
      const derived = new Date(origin);
      derived.setUTCFullYear(derived.getUTCFullYear() + termYears);
      monthsToMaturity = monthsBetween(asOf, derived);
      reasons.push(`Maturity derived from origination plus a ${termYears}-year term`);
    }
  }

  const rateGapBps = (Number.isFinite(rate) && Number.isFinite(currentRate))
    ? Math.round((currentRate - rate) * 100)
    : null;

  // What has to be refinanced, and whether the asset can carry it at today's
  // rate. This is the maturity wall made specific: a seller who cannot
  // refinance out of their own NOI is not holding a position they can defend.
  const monthsRun = monthsToMaturity === null ? 0 : Math.max(0, monthsToMaturity);
  const balanceAtMaturity = balanceAfter({
    balance, annualRate: rate ?? 0, amortizationYears, months: monthsRun, interestOnly,
  });

  let refinanceDSCR = null;
  let refinanceSupportable = null;
  if (Number.isFinite(currentRate) && currentRate > 0
      && Number.isFinite(stabilizedNOI) && balanceAtMaturity > 0) {
    // The same payment function the model uses, so the refinance test and the
    // buyer's own debt service cannot drift onto two definitions.
    const annualService = amortizingPayment(balanceAtMaturity, currentRate / 100, amortizationYears) * 12;
    refinanceDSCR = annualService > 0 ? stabilizedNOI / annualService : null;
    if (refinanceDSCR !== null) {
      refinanceSupportable = refinanceDSCR >= minDSCR;
      if (!refinanceSupportable) {
        reasons.push(
          `Refinancing ${Math.round(balanceAtMaturity).toLocaleString()} at ${currentRate}% `
          + `gives DSCR ${refinanceDSCR.toFixed(2)}x, below the ${minDSCR}x covenant`,
        );
      }
    }
  }

  // EVERY CAUSE IS COLLECTED, not just the decisive one. A construction loan
  // that is both floating AND unrefinanceable has two independent reasons the
  // seller is stuck, and an `else if` chain reports whichever was tested first
  // — which hid "floating rate" behind the refinance arithmetic on exactly the
  // deal the floating rate describes. The LEVEL is the worst cause; the
  // REASONS are all of them, because the reasons are what gets said on a call.
  const causes = [];
  if (refinanceSupportable === false) causes.push(URGENCY.HIGH); // reason already recorded above
  if (String(rateType).toLowerCase() === 'variable') {
    causes.push(URGENCY.HIGH);
    reasons.push('Floating rate: the payment moves against the seller without a maturity date');
  }
  if (monthsToMaturity !== null && monthsToMaturity <= IMMINENT_MONTHS) {
    causes.push(URGENCY.HIGH);
    reasons.push(`Matures in ${monthsToMaturity} month(s)`);
  } else if (monthsToMaturity !== null && monthsToMaturity <= HORIZON_MONTHS) {
    causes.push(URGENCY.WATCH);
    reasons.push(`Matures in ${monthsToMaturity} month(s); refinancing is already a live question`);
  } else if (monthsToMaturity !== null) {
    causes.push(URGENCY.NONE);
  } else {
    reasons.push('No maturity date and no origination plus term; maturity pressure not assessed');
  }

  const RANK = { [URGENCY.UNKNOWN]: 0, [URGENCY.NONE]: 1, [URGENCY.WATCH]: 2, [URGENCY.HIGH]: 3 };
  const urgency = causes.length
    ? causes.reduce((worst, c) => (RANK[c] > RANK[worst] ? c : worst), URGENCY.NONE)
    : URGENCY.UNKNOWN;

  // Only claim the seller is comfortable once nothing else has raised a hand.
  if (urgency === URGENCY.NONE && monthsToMaturity !== null) {
    reasons.push(
      `Matures in ${monthsToMaturity} month(s) at ${rate}% fixed; this seller has no reason to move`,
    );
  }

  // A rate gap is context on every one of those, not a cause of its own: it
  // says how much the refinance will hurt, not whether it is due.
  if (rateGapBps !== null && rateGapBps > 0 && urgency !== URGENCY.NONE) {
    reasons.push(`Rate gap ${rateGapBps} bps: ${rate}% against ${currentRate}% today`);
  }

  return {
    urgency,
    freeAndClear: false,
    monthsToMaturity,
    rateGapBps,
    balanceAtMaturity,
    refinanceDSCR,
    refinanceSupportable,
    reasons,
  };
}
