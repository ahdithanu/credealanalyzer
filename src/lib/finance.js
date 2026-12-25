/**
 * CRE underwriting engine.
 *
 * A monthly discrete-period model covering the construction/renovation period
 * and the operating hold, terminating in a sale. Every figure the UI reports is
 * derived from the monthly schedule this module produces — there are no
 * shortcut formulas layered on top of it.
 *
 * What this fixes relative to the original single-formula implementation:
 *   - Returns are a true IRR solved from dated cash flows, not a CAGR applied
 *     to a total-return ratio.
 *   - Sale proceeds net the OUTSTANDING loan balance and cost of sale, so
 *     principal amortisation accrues to equity as it should.
 *   - Exit is priced off forward 12-month NOI, not year-one NOI.
 *   - Revenue, expenses and assessed value escalate; lease-up is modelled.
 *   - Operating expenses split fixed/variable so lease-up doesn't understate cost.
 *   - Construction interest is capitalised into basis via an interest reserve.
 *   - "Cap rate on cost" is reported as yield-on-cost, alongside the development
 *     spread to exit cap — the metric that actually decides a ground-up deal.
 *   - Going-in cap rate is reported separately from yield on cost, because they
 *     are different numbers and only one of them exists for a ground-up deal.
 *   - Break-even occupancy answers "how empty can this get before it stops
 *     paying its own bills", which no return metric answers.
 *   - Debt can be sized to the binding lender constraint instead of falling out
 *     of an equity-percentage input (opt in with `deal.sizeDebtToConstraints`).
 *
 * CONVENTION, deliberate and worth a reader's attention: a GROUND-UP deal runs
 * no operating statement during construction — no revenue, no capital reserve —
 * but it DOES hold land from month 0, and land is taxed from month 0. That tax
 * is charged here as its own budget line (`budget.landCarry`), on the land
 * basis at the jurisdiction's own rate, drawn month by month across the build
 * and therefore accruing interest into the reserve like any other draw. It used
 * to be buried inside the ground-up soft cost load instead, at a flat 14% of
 * hard cost against 6-8% for acquisition and TI. A flat percentage of HARD cost
 * is not a rate on LAND over a DURATION: a Houston build at 2.81% and a Miami
 * build at 1.02% carried the identical implied load, and their yields on cost
 * are compared side by side on the Pipeline screen. constructionTypes.groundUp
 * .softCostPct has been relieved of exactly the carry it was standing in for
 * (14.00% -> 12.99%; the derivation is documented there), so the tax is charged
 * once, not twice. A repositioning deal's land tax continues to arrive through
 * its renovation-period operating statement, where it always did.
 */

import { propertyTypes, constructionTypes } from './propertyTypes';
import { getPropertyTaxRate } from './markets';
import { firmDefault } from './firmDefaults';
import { unmeasuredInputs } from './materialInputs';

/**
 * Works budget, as a share of purchase price, below which an acquisition is
 * treated as stabilised and underwritten from day one.
 *
 * 2% buys turnover paint and a roof patch on a building that is already let;
 * it does not buy a repositioning. Exported so the UI can say which side of it
 * a deal sits on, and so a test can sit on both sides of it deliberately.
 */
export const STABILISED_WORKS_THRESHOLD = 0.02;

export const DEFAULT_ASSUMPTIONS = {
  rentGrowth: 0.03,           // annual
  expenseGrowth: 0.025,       // annual
  assessmentGrowth: 0.025,    // annual growth in assessed value
  variableOpexShare: 0.30,    // share of opex that scales with occupancy
  costOfSalePct: 0.015,       // brokerage + closing at disposition
  interestOnlyMonths: null,   // post-completion IO period; null = through stabilization
  initialOccupancy: 0,        // occupancy at completion, before lease-up
  inPlaceRevenue: 0,          // annual in-place revenue during renovation
};

// ─── primitives ──────────────────────────────────────────────────────────────

/**
 * Level payment for a fully-amortising loan.
 */
export function amortizingPayment(principal, annualRate, termYears) {
  const n = Math.round(termYears * 12);
  if (!(principal > 0) || n <= 0) return 0;
  const r = annualRate / 12;
  if (r === 0) return principal / n;
  const g = Math.pow(1 + r, n);
  return (principal * r * g) / (g - 1);
}

/**
 * Internal rate of return for evenly-spaced cash flows, solved by bisection.
 *
 * Bisection rather than Newton-Raphson: it cannot diverge, and an underwriting
 * tool returning a wrong-but-confident number is worse than returning null.
 * Returns null when no rate exists (no sign change, or no bracketed root) —
 * callers must render that as "n/a", never as 0.
 *
 * KNOWN LIMIT: it returns the FIRST bracketed root and does not detect that
 * others exist. A series that alternates sign more than once — a mid-life
 * capital call, a refinance, a lease-up year that flips negative after
 * distributions have started — can admit several, and this returns one of them.
 * The solver is not the place to fix that; `countSignChanges` and
 * `irrWithDiagnostics` below detect it, and runModel threads the verdict onto
 * `returns.irrDiagnostics` so a surface can say so.
 *
 * @param {number[]} cashFlows Flow at each period; index 0 is time zero.
 * @returns {number|null} Rate per period.
 */
export function irr(cashFlows, { tol = 1e-10, maxIter = 300 } = {}) {
  if (!Array.isArray(cashFlows) || cashFlows.length < 2) return null;
  if (cashFlows.some((c) => !Number.isFinite(c))) return null;
  if (!cashFlows.some((c) => c > 0) || !cashFlows.some((c) => c < 0)) return null;

  const npv = (r) => {
    let acc = 0;
    for (let i = 0; i < cashFlows.length; i++) acc += cashFlows[i] / Math.pow(1 + r, i);
    return acc;
  };

  // Candidate lower bounds, deepest first. A rate close to -100% divides a late
  // flow by a vanishing number, and on a schedule of more than a few dozen
  // periods that overflows: flows of both signs then give +Infinity - Infinity,
  // which is NaN. NaN fails EVERY comparison, so a fixed lower bound of -0.9999
  // slipped past both `fLo * fHi > 0` guards below and bisection converged on a
  // bound that is not a root at all. On a 78-month deal that returned half its
  // equity it reported a monthly IRR of exactly 1.0 — a +409,500% annual return
  // beside a 0.50x multiple — on 52 of 396 sample parameter combinations. Only a
  // finite evaluation may serve as a bracket end.
  let lo = null;
  let fLo = null;
  for (const candidate of [-0.9999, -0.999, -0.99, -0.9, -0.5]) {
    const f = npv(candidate);
    if (Number.isFinite(f)) { lo = candidate; fLo = f; break; }
  }
  if (lo === null) return null;

  let hi = 1.0;
  let fHi = npv(hi);
  if (!Number.isFinite(fHi)) return null;

  // Expand the upper bound before giving up.
  let expand = 0;
  while (fLo * fHi > 0 && expand < 60) {
    hi *= 2;
    fHi = npv(hi);
    if (!Number.isFinite(fHi)) return null;
    expand++;
  }
  if (!(fLo * fHi <= 0)) return null;

  let root = null;
  for (let i = 0; i < maxIter; i++) {
    const mid = (lo + hi) / 2;
    const fMid = npv(mid);
    if (Math.abs(fMid) < tol || (hi - lo) / 2 < 1e-12) { root = mid; break; }
    if (fLo * fMid <= 0) { hi = mid; fHi = fMid; } else { lo = mid; fLo = fMid; }
  }
  if (root === null) root = (lo + hi) / 2;

  // The bracket says a root exists; this says the returned rate IS one. A
  // truncated loop, a bracket that straddles a pole rather than a zero, or an
  // arithmetic overflow anywhere in between all end here with an NPV nowhere
  // near zero, and a rate that does not zero the NPV is not an IRR. Measured
  // against the size of the flows, because "close to zero" on a $90m schedule
  // is not the same number of dollars as on a $900k one.
  const scale = cashFlows.reduce((s, c) => Math.max(s, Math.abs(c)), 0);
  const residual = npv(root);
  if (!Number.isFinite(residual) || Math.abs(residual) > Math.max(tol, scale * 1e-6)) return null;
  return root;
}

/**
 * Sign changes in a cash flow series, ignoring zero periods.
 *
 * NPV(r) is the polynomial `sum c_i * x^i` in x = 1/(1+r), and x > 0 for every
 * r > -100%. Descartes' rule of signs bounds the number of positive roots of
 * that polynomial by the number of sign changes in its coefficients, so a
 * series with at most one sign change has at most one IRR above -100% and the
 * rate `irr()` returns IS the deal return. Two or more and it is A rate that
 * zeroes the NPV, not THE rate, and nothing may present it as the return
 * without saying so.
 *
 * Zero periods are skipped rather than counted: a month with no flow is not a
 * change of direction, and counting it would report multiple roots on every
 * schedule with an idle month.
 *
 * @returns {number|null} null when the series is not a finite numeric array —
 *   unknown, not zero, since zero sign changes is itself a meaningful answer
 *   (no IRR exists at all).
 */
export function countSignChanges(cashFlows) {
  if (!Array.isArray(cashFlows)) return null;
  let changes = 0;
  let prev = 0;
  for (const c of cashFlows) {
    if (!Number.isFinite(c)) return null;
    const s = Math.sign(c);
    if (s === 0) continue;
    if (prev !== 0 && s !== prev) changes++;
    prev = s;
  }
  return changes;
}

/**
 * `irr()` plus the evidence for whether the answer is unique.
 *
 * Deliberately a separate export: irr() keeps returning number-or-null because
 * a dozen callers depend on that shape, and widening it would have every one of
 * them silently comparing an object against a rate.
 *
 * @returns {{rate:number|null, signChanges:number|null, uniquenessGuaranteed:boolean|null}}
 *   `uniquenessGuaranteed` is deliberately NOT called `unique`, because
 *   Descartes' rule bounds the root count from ABOVE and says nothing from
 *   below. One sign change PROVES at most one root, so `true` is a guarantee.
 *   Two or more proves nothing either way: `false` means uniqueness was not
 *   established, NOT that several rates exist. The distinction is not
 *   pedantic — all three sample deals that trip this have exactly one real
 *   IRR, and `irrWithDiagnostics([-1, 3, -9])` has none at all while still
 *   counting two sign changes. A surface that reads `false` as "there are
 *   several returns" would be stating a falsehood about most deals that
 *   trip it.
 */
export function irrWithDiagnostics(cashFlows, options = {}) {
  const signChanges = countSignChanges(cashFlows);
  return {
    rate: irr(cashFlows, options),
    signChanges,
    // Unknown stays unknown. `true` here would assert uniqueness about a series
    // this function could not even read.
    uniquenessGuaranteed: signChanges === null ? null : signChanges <= 1,
  };
}

/** Compound a per-period rate to an annual rate. */
export function annualize(monthlyRate, periodsPerYear = 12) {
  if (monthlyRate === null || !Number.isFinite(monthlyRate)) return null;
  return Math.pow(1 + monthlyRate, periodsPerYear) - 1;
}

/** Net present value at a per-period discount rate. */
export function npv(rate, cashFlows) {
  return cashFlows.reduce((acc, c, i) => acc + c / Math.pow(1 + rate, i), 0);
}

// ─── debt sizing ─────────────────────────────────────────────────────────────

/**
 * The lender's sizing tests.
 *
 * These are deliberately the same numbers as the credit covenants in
 * validation.js, which imports them from here: a loan sized against one set of
 * limits and then tested against another would be flagged the day it is drawn.
 */
export const DEFAULT_DEBT_SIZING = {
  maxLTC: 0.70,
  minDSCR: 1.25,
  minDebtYield: 0.08,
};

/**
 * Size a loan to the binding lender constraint.
 *
 * A lender runs all three tests and funds the smallest answer. The binding test
 * is returned with the amount because it is the more useful half: an
 * LTC-constrained deal is solved with more equity, a coverage-constrained deal
 * is not solved with equity at all, and the two call for different phone calls.
 *
 * A constraint that cannot be evaluated — no basis, no coverage floor, no
 * amortisation term — is returned as null rather than as zero or Infinity, so
 * an untested constraint can neither bind nor silently disappear from the
 * comparison. Zero appears only where it is a measured answer: NOI at or below
 * zero supports no debt, and a firm policy of no leverage is a limit of zero
 * rather than an absent test.
 *
 * Coverage is tested over every year the covenant governs, not just the first.
 * `coverage` carries those years as {noi, debtServicePerDollar} pairs, each
 * priced off the debt service the schedule actually charges in that year — an
 * interest-only year and an amortising year are different tests on the same
 * loan. Without it a deal whose NOI does not grow monotonically is sized to a
 * coverage it breaches in year two, and a loan drawn during interest-only is
 * sized against a payment the model never charges.
 *
 * @param {number} projectCost    Basis the LTC test is measured against.
 * @param {number} stabilizedNOI  Annual NOI at stabilization; sizes the debt yield.
 * @param {number} annualRate     Decimal, e.g. 0.065 — not percent.
 * @param {number} termYears      Amortisation term for the coverage test.
 * @param {Array}  [coverage]     Covenant years; defaults to one amortising stabilised year.
 * @returns {{loanAmount:number|null, bindingConstraint:('ltc'|'dscr'|'debtYield'|null), constraints:Object}}
 */
export function sizeDebt({
  projectCost,
  stabilizedNOI,
  annualRate,
  termYears,
  coverage,
  maxLTC = DEFAULT_DEBT_SIZING.maxLTC,
  minDSCR = DEFAULT_DEBT_SIZING.minDSCR,
  minDebtYield = DEFAULT_DEBT_SIZING.minDebtYield,
} = {}) {
  const noiKnown = Number.isFinite(stabilizedNOI);
  // Debt service is linear in principal, so one dollar of loan prices the test.
  const coverageYears = Array.isArray(coverage) && coverage.length > 0
    ? coverage
    : [{ noi: stabilizedNOI, debtServicePerDollar: amortizingPayment(1, annualRate, termYears) * 12 }];

  // The lender funds the smallest loan that clears coverage in EVERY year, so
  // the binding year is the worst one, not the first one.
  let dscrLimit = null;
  if (minDSCR > 0) {
    for (const year of coverageYears) {
      if (!Number.isFinite(year.noi) || !(year.debtServicePerDollar > 0)) continue;
      const limit = Math.max(0, year.noi / (minDSCR * year.debtServicePerDollar));
      if (dscrLimit === null || limit < dscrLimit) dscrLimit = limit;
    }
  }

  const constraints = {
    // A maxLTC of zero is a policy of no leverage — a measured limit of zero,
    // not an untestable constraint. Treating it as unevaluable drops the test
    // and funds whatever coverage allows.
    ltc: Number.isFinite(projectCost) && projectCost > 0 && Number.isFinite(maxLTC) && maxLTC >= 0
      ? projectCost * maxLTC
      : null,
    dscr: dscrLimit,
    debtYield: noiKnown && minDebtYield > 0 ? Math.max(0, stabilizedNOI / minDebtYield) : null,
  };

  // Fixed order, and a strict comparison, so that a tie always reports the same
  // binding test rather than flickering between two on rounding noise.
  let loanAmount = null;
  let bindingConstraint = null;
  for (const key of ['ltc', 'dscr', 'debtYield']) {
    const limit = constraints[key];
    if (limit === null) continue;
    if (loanAmount === null || limit < loanAmount) {
      loanAmount = limit;
      bindingConstraint = key;
    }
  }

  return { loanAmount, bindingConstraint, constraints };
}

// Sizing is a fixed point: the loan changes capitalised interest, which changes
// basis, which changes property tax and so NOI, which resizes the loan. The
// feedback is negative and small, so a handful of passes settles it; the result
// carries `converged` rather than pretending a truncated loop is exact.
const SIZING_MAX_PASSES = 8;
const SIZING_TOLERANCE = 1; // dollars

/**
 * Debt service per dollar of permanent balance, month by month, on the schedule
 * the model actually charges: interest-only first, then level amortisation.
 *
 * Every term is linear in principal — interest is balance x rate, the payment
 * scales with the loan — so a unit loan prices each coverage year exactly,
 * including the years still inside the interest-only period where the
 * amortising payment is not being paid at all.
 */
function unitDebtServiceSchedule({ operatingMonths, through, annualRate, termYears, interestOnlyMonths }) {
  const monthlyRate = annualRate / 12;
  const payment = amortizingPayment(1, annualRate, termYears);
  const schedule = [];
  let balance = 1;
  for (let t = 0; t < through; t++) {
    // Past the hold the schedule is only ever projected, and runModel's
    // stabilised window falls back to the full payment there; mirror it, so the
    // loan is sized to the same coverage the model goes on to report.
    if (t >= operatingMonths) { schedule.push(payment); continue; }
    const interest = balance * monthlyRate;
    if (t < interestOnlyMonths) { schedule.push(interest); continue; }
    const debtService = Math.min(payment, balance + interest);
    balance = Math.max(0, balance + interest - debtService);
    schedule.push(debtService);
  }
  return schedule;
}

/**
 * The twelve-month windows the DSCR covenant is tested over, priced per dollar
 * of permanent balance.
 *
 * Both windows validation.js can flag are included: the stabilised year, which
 * is what `operating.stabilizedDSCR` reports, and every complete rolling year
 * from stabilisation onward, which is what `minStabilizedDSCR` — the figure the
 * covenant is actually tested against — takes the minimum of. Sizing to the
 * first year alone puts a deal in breach the moment NOI stops growing
 * monotonically, which is any deal whose expense growth outruns its rent growth.
 */
function coverageWindows(model) {
  const C = model.timeline.constructionMonths;
  const N = model.timeline.operatingMonths;
  const stabStart = model.operating.stabilizationMonth - C;
  const unit = unitDebtServiceSchedule({
    operatingMonths: N,
    through: Math.max(N, stabStart + 12),
    annualRate: model.financing.interestRate / 100,
    termYears: model.financing.loanTerm,
    interestOnlyMonths: model.operating.interestOnlyMonths,
  });
  const perDollar = (from) => {
    let sum = 0;
    for (let k = from; k < from + 12; k++) sum += unit[k];
    return sum;
  };

  const windows = [{ noi: model.operating.stabilizedNOI, debtServicePerDollar: perDollar(stabStart) }];
  for (let t = stabStart; t + 12 <= N; t++) {
    let noi = 0;
    for (let k = t; k < t + 12; k++) noi += model.months[C + k].noi;
    windows.push({ noi, debtServicePerDollar: perDollar(t) });
  }
  return windows;
}

function runSizedToConstraints(deal, overrides) {
  const unsized = { ...deal, sizeDebtToConstraints: false };
  let model = runModel(unsized, overrides);
  // The request survives even where it cannot be acted on. Without this a deal
  // put in credit-box mode whose model never reached a schedule is
  // indistinguishable from one that never asked, and the only place the request
  // still exists is the deal record — which is not what the caller is holding.
  if (model.incomplete) {
    return { ...model, financing: { ...model.financing, sizingRequested: true } };
  }

  const limits = { ...DEFAULT_DEBT_SIZING, ...(deal.debtSizing || {}) };
  const { baseProjectCost } = model.budget;
  let sizing = null;
  let converged = false;
  let passes = 0;

  while (passes < SIZING_MAX_PASSES) {
    passes++;
    sizing = sizeDebt({
      projectCost: model.budget.totalProjectCost,
      stabilizedNOI: model.operating.stabilizedNOI,
      coverage: coverageWindows(model),
      // Read back off the model rather than off the deal, so the resolved
      // defaults cannot drift from the terms the schedule was actually built on.
      annualRate: model.financing.interestRate / 100,
      termYears: model.financing.loanTerm,
      ...limits,
    });
    if (sizing.loanAmount === null) break;

    // The constraints are measured against the PERMANENT balance — commitment
    // plus the interest capitalised during construction — so the commitment
    // that gets funded is the target net of that reserve. Sizing the commitment
    // itself would fund a balance above every limit it was sized to.
    const commitment = Math.min(
      Math.max(sizing.loanAmount - model.budget.capitalizedInterest, 0),
      baseProjectCost,
    );
    // `downPayment` is a share of TOTAL project cost, so inverting a target
    // loan COMMITMENT through it has to divide by total cost, not by base cost.
    // Dividing by base cost here asked for an equity cheque of the right size
    // measured against the wrong denominator, and funded a commitment above the
    // one the lender sized. Total cost is read off the current pass and the
    // loop re-tests convergence against the permanent balance, so a stale
    // reserve estimate costs a pass rather than accuracy.
    const equityTarget = baseProjectCost - commitment;
    const nextDownPayment = model.budget.totalProjectCost > 0
      ? (equityTarget / model.budget.totalProjectCost) * 100
      : 100;
    const next = runModel({ ...unsized, downPayment: nextDownPayment }, overrides);
    converged = Math.abs(next.financing.permanentLoanBalance - sizing.loanAmount) < SIZING_TOLERANCE;
    model = next;
    if (converged) break;
  }

  // Whether the flag on the deal was actually HONOURED, stated rather than left
  // to be inferred. When no lender test can be evaluated the loop breaks on its
  // first pass and the model returned is the unsized one — an equity-derived
  // loan, sitting under a sizeDebtToConstraints flag, with a fully populated
  // financing.loanCommitment beside a sizing.loanAmount of null. Callers were
  // reading that null and guessing what it meant; two of them guessed
  // differently, and one reported an unapplied constraint as an unconverged
  // one. `honoured: false` is the fact, and it is the engine's to state.
  const honoured = sizing !== null && sizing.loanAmount !== null;
  return {
    ...model,
    financing: {
      ...model.financing,
      sizingRequested: true,
      sizing: { ...sizing, passes, converged, honoured },
    },
  };
}

// ─── the model ───────────────────────────────────────────────────────────────

/**
 * Run the full monthly model for a deal.
 *
 * Timeline: month 0 is the land/asset closing. Construction or renovation runs
 * for `constructionMonths`. Operations then run for `holdPeriod` years, with the
 * sale at the end of the final operating month.
 *
 * @returns {Object} schedule + derived metrics + the assumptions actually used.
 */
export function runModel(deal = {}, overrides = {}) {
  // Sizing needs a finished schedule to read stabilised NOI and basis off, so
  // it runs the model and re-runs it against the constrained loan. Opt-in: an
  // existing deal carries an equity percentage, and honouring that input is the
  // documented behaviour everything else in the app is built on.
  if (deal.sizeDebtToConstraints) return runSizedToConstraints(deal, overrides);

  const {
    propertyType = 'carwash',
    constructionType = 'groundUp',
    purchasePrice = 0,
    constructionCost = 0,
    buildingSize = 0,
    units = 0,
    downPayment = 25,
    interestRate = 6.5,
    loanTerm = 25,
    grossRevenue: rentRevenue = 0,
    exitCapRate = 6.5,
    holdPeriod = 5,
    location = '',
  } = deal;

  /**
   * OTHER INCOME, as its own input.
   *
   * Laundry, parking, pet rent, RUBS. It was previously only expressible by
   * folding it into the rent figure, which made two different quantities one
   * number — and the 1% rule in the buy box tests RENT against price, so a
   * rent line carrying $40,000 of parking income passes a test it should not.
   *
   * Added to gross POTENTIAL revenue, so it scales with occupancy alongside
   * rent. That matches the playbook's own formula — units x rent x 12 plus
   * other income, the whole thing times occupancy — and is right for the lines
   * this actually covers: an empty unit pays no RUBS and parks no car.
   *
   * It therefore also sits in the base the expense ratio is struck on, which is
   * consistent with a ratio keyed off a T-12 (expenses over total income) and
   * is why `operating.otherIncome` is reported rather than silently absorbed.
   */
  const otherIncome = Math.max(0, deal.otherIncome ?? 0);
  const grossRevenue = Math.max(0, rentRevenue) + otherIncome;

  const typeCfg = propertyTypes[propertyType] || propertyTypes.carwash;
  const constCfg = constructionTypes[constructionType] || constructionTypes.groundUp;
  // Vacancy and the expense ratio fall back to the firm's own assumption set,
  // by property type, rather than to a single figure hardcoded here. The
  // screening tier already resolves them that way, and two tiers pricing the
  // same asset off different house defaults — 35% opex here against the firm's
  // 21% for retail — is a divergence neither tier can be held to.
  const vacancyRate = deal.vacancyRate ?? firmDefault('vacancyRate', propertyType) ?? 5;
  const operatingExpenseRatio =
    deal.operatingExpenseRatio ?? firmDefault('operatingExpenseRatio', propertyType) ?? 35;
  const a = { ...DEFAULT_ASSUMPTIONS, ...overrides, ...(deal.assumptions || {}) };

  /**
   * WHICH SCHEDULE THIS DEAL GETS.
   *
   * `constructionTypes.acquisition` carries `timeframe: 12`, so a stabilised
   * building bought with no works was given a 12-month construction period, a
   * lease-up ramp from zero occupancy and an interest reserve — a development
   * schedule for a deal with nothing to develop. Total cost came out above the
   * purchase price and the going-in cap read n/a on an asset whose whole
   * attraction is its in-place income.
   *
   * So the works budget decides, not the label. Below the threshold there is
   * nothing to build, and the deal is underwritten from day one.
   *
   * THE THRESHOLD IS A CLIFF, deliberately and visibly: a deal at 2.1% of price
   * in works gets a construction period and one at 1.9% does not. That is why
   * the chosen mode is reported on `timeline.mode` rather than inferred by each
   * surface — a reader who disagrees with the classification can see it and
   * override `constructionMonths` directly.
   */
  const worksBudget = Math.max(0, constructionCost) + Math.max(0, deal.ffe ?? 0);
  const isStabilisedAcquisition = constCfg.hasInPlaceIncome
    && worksBudget <= Math.max(0, purchasePrice) * STABILISED_WORKS_THRESHOLD;
  const scheduleMode = isStabilisedAcquisition
    ? 'stabilised-acquisition'
    : (constCfg.hasInPlaceIncome ? 'repositioning' : 'development');

  const propertyTaxRate = deal.propertyTaxRate ?? getPropertyTaxRate(location);
  /**
   * PROPERTY TAX, stated three ways, in order of authority.
   *
   * 1. `propertyTaxAnnual` — the bill, in dollars. Wins outright. This is the
   *    figure a listing actually quotes, and deriving it from a rate and a
   *    basis when it is already known introduces error for no gain.
   * 2. `assessedValue` — the basis the rate is struck on. This is also how a
   *    non-reassessing state is expressed: you carry the existing assessment.
   * 3. Neither — the rate is struck on total project cost, which for an
   *    acquisition is the price and for a repositioning is price plus works.
   *
   * `reassessOnSale` defaults true, because that is what happens in most of the
   * country and what case 3 computes. Turning it OFF without supplying a basis
   * or a bill asks for a number the engine does not have: the carried-over
   * assessment is a fact about the seller, not about this deal. That case is
   * flagged rather than guessed — see `propertyTaxBasisUnknown`.
   */
  const nonNegative = (x) => (Number.isFinite(x) && x >= 0 ? x : null);
  const propertyTaxAnnual = nonNegative(deal.propertyTaxAnnual);
  const assessedValueInput = nonNegative(deal.assessedValue);
  const reassessOnSale = deal.reassessOnSale ?? true;
  const propertyTaxBasisUnknown =
    propertyTaxAnnual === null && assessedValueInput === null && !reassessOnSale;

  /**
   * WHAT STANDS BEHIND THE TAX FIGURE, as five distinct answers.
   *
   * A rate of zero used to produce a tax of zero and no comment, which is
   * correct for a jurisdiction that levies none and badly wrong for the case it
   * is actually used for: a listing whose expenses are quoted with tax bundled
   * inside them and not broken out. One real prospect reported an effective
   * expense ratio equal to its keyed ratio, to the decimal, with no warning —
   * a confident-looking figure that silently excluded the single largest
   * operating cost an American apartment building carries.
   *
   * `propertyTaxInOpex` is the honest way to say that: the engine charges no
   * separate tax AND says the keyed ratio is carrying it. 'unstated' is the
   * remaining case — a zero rate with nothing to explain it — which charges
   * nothing but refuses to present the result as a complete expense load.
   */
  const propertyTaxInOpex = deal.propertyTaxInOpex === true;
  const propertyTaxStatus = propertyTaxInOpex ? 'in-opex'
    : propertyTaxAnnual !== null ? 'billed'
      : assessedValueInput !== null ? 'assessed'
        : !(propertyTaxRate > 0) ? 'unstated'
          : 'rate-on-cost';
  // A per-deal input, like constructionMonths, so the renovation timeline is
  // keyed rather than fixed at the property type's 15 months. Zero for a
  // stabilised acquisition: an asset that is already let does not lease up,
  // and a 0 here starts the operating schedule at stabilised occupancy through
  // the lease-up branch below rather than needing initialOccupancy set too.
  const leaseUpMonths = Math.max(0, Math.round(
    deal.leaseUpMonths ?? a.leaseUpMonths
    ?? (isStabilisedAcquisition ? 0 : (typeCfg.leaseUpMonths ?? 12)),
  ));
  // Lenders hold construction-to-perm debt interest-only until the asset
  // stabilises; amortising from completion charges principal against a
  // building that is still leasing up.
  const interestOnlyMonths = a.interestOnlyMonths ?? leaseUpMonths;
  const expenseRecoveryRate = deal.expenseRecoveryRate ?? typeCfg.expenseRecoveryRate ?? 0;
  // Read from the firm's assumption set, not hardcoded here. 0.20 is the house
  // standard and it lives in FIRM_DEFAULTS.global.gpCoInvestShare; written out
  // as a literal in this file, raising the house standard changed the
  // governance layer and left the model splitting the equity cheque the old
  // way. Undefined stays undefined rather than falling back to a literal: with
  // no house standard there is no split, and `financing.gpCoInvest` below
  // reports that as unknown rather than as a confident 80/20.
  const gpCoInvestShare = deal.gpCoInvestShare ?? firmDefault('gpCoInvestShare', propertyType);
  const capexReserveAnnual =
    typeCfg.revenueBasis === 'unit' && units > 0
      ? (typeCfg.capexReservePerUnit ?? 300) * units
      : (typeCfg.capexReservePerSF ?? 0.25) * buildingSize;

  // Overridable per deal so a stabilised acquisition — bought and let, with no
  // works — can be modelled without inventing a construction period for it.
  const C = Math.max(0, Math.round(
    deal.constructionMonths ?? (isStabilisedAcquisition ? 0 : (constCfg.timeframe ?? 0)),
  ));
  const N = Math.max(0, Math.round(holdPeriod * 12));

  // Budget ------------------------------------------------------------------
  // Line items mirror a standard sources & uses schedule so the UI can render
  // it directly: contingency, the land carry and the interest reserve are their
  // own lines rather than being folded into hard cost.
  const land = Math.max(0, purchasePrice);
  const hardCost = Math.max(0, constructionCost);
  const softCost = hardCost * (deal.softCostPct ?? constCfg.softCostPct);
  const ffe = Math.max(0, deal.ffe ?? 0);
  const contingencyRate = deal.contingencyRate ?? constCfg.contingency;
  const contingency = (hardCost + softCost + ffe) * contingencyRate;
  const financingCosts = Math.max(0, deal.financingCosts ?? 0);

  // Construction-period property tax on the land, for a deal that runs no
  // operating statement to charge it through. A repositioning deal charges the
  // same bill month by month inside `inPlaceTax` below, so charging it here too
  // would double it — hence the gate on `hasInPlaceIncome`, which is the same
  // gate that decides whether a renovation P&L exists at all.
  //
  // The basis is the ACQUISITION basis, not total project cost: the land is
  // what is owned and assessed during the build, and total project cost is not
  // known until the interest reserve — which this line feeds, by drawing on the
  // loan — has finished accumulating. Striking it on total cost would be
  // circular; striking it on land is safe because land is known at closing.
  // Verified in finance.test.js: the carry equals land x rate x months and does
  // not move when construction cost, contingency or the reserve move.
  const landCarryMonths = constCfg.hasInPlaceIncome ? 0 : C;
  const landCarry = land * (propertyTaxRate / 100) * (landCarryMonths / 12);

  // Contingency does NOT cover the land carry. Contingency prices the risk of
  // construction cost overrunning; a tax bill on a known basis at a published
  // rate over a known duration has no overrun to price, and loading it would
  // charge 15% of a certainty.
  //
  // A KNOWN CONSEQUENCE, stated rather than discovered later: the soft-cost
  // relief that came with this line DID carry contingency, so relieving 1.01
  // points of soft cost also relieved 15% of that. A ground-up deal whose carry
  // is exactly the portfolio-average 1.0102% of hard cost therefore comes out
  // ~0.15% of hard cost CHEAPER than before, not neutral. That is structural,
  // not an error in the derivation, and re-deriving the mean will not remove
  // it. Removing it means deciding whether contingency should ride on the carry
  // after all — which is the same question answered "no" above, and answering
  // it "no" is what produces the discount.
  //
  // Also inherited: the operating period assesses tax on TOTAL project cost,
  // which now contains this carry, so construction-period tax is taxed again
  // each operating year (~$9.5K/yr on Katy) and reaches the exit through
  // forward NOI. That follows from the pre-existing `assessed = totalProjectCost`
  // convention rather than from this line, and the no-circularity claim above
  // is scoped to the BUILD period, where the basis is land and is known.
  const baseProjectCost =
    land + hardCost + softCost + ffe + contingency + landCarry + financingCosts;

  const equityShare = downPayment / 100;
  const monthlyRate = interestRate / 100 / 12;

  // A non-finite input is UNKNOWN, and it has to land on the same incomplete
  // path a zero hold period does. NaN satisfies neither `N === 0` nor
  // `baseProjectCost <= 0` — every comparison against NaN is false — so a deal
  // carrying one ran the whole schedule and came back `incomplete: false`
  // beside a stabilised NOI of 0, an equity multiple of 0 and a development
  // spread of -650 bps: confident zeros in precisely the fields this path
  // exists to report as unknown. Because `incomplete` was false, validate()
  // raised no flag and screeningVerdict() printed an affirmative "does not meet
  // stated criteria" about a model that was never computed. It is reachable
  // without hand-editing anything: sensitivity's Downside scenario scales
  // constructionCost, and every memo runs it.
  const finite = (x) => (Number.isFinite(x) ? x : null);
  const modellable = [
    N, C, baseProjectCost, equityShare, landCarry,
    grossRevenue, vacancyRate, operatingExpenseRatio,
    interestRate, loanTerm, exitCapRate, propertyTaxRate,
    // Derived, but they drive the schedule just as directly: a unit count of
    // Infinity reaches the NOI through the reserve, not through the budget.
    capexReserveAnnual, leaseUpMonths, interestOnlyMonths, expenseRecoveryRate,
  ].every((x) => Number.isFinite(x));

  /**
   * A material input nobody supplied routes here too.
   *
   * `grossRevenue = 0` above is a destructuring default, so a deal whose
   * revenue was never entered arrives indistinguishable from one entered as
   * zero — and the schedule then runs, producing a yield on cost of -1.30% and
   * a DSCR of -0.52x. Those are not pessimistic readings of a bad deal. They
   * are confident figures about a deal that has not been measured, and nothing
   * downstream can tell them from the real thing.
   *
   * The raw record is consulted because it is the only place the distinction
   * survives. This path already exists for a schedule that cannot be built and
   * already reports `incomplete: true` with nulls throughout, which is exactly
   * the right answer here: not measured, rather than measured and dreadful.
   *
   * BLANKS ONLY, at this layer. A revenue of zero passed deliberately is an
   * instruction to a calculator, and guards below depend on being able to
   * follow it: break-even reports null rather than 300% when reimbursement
   * potential is the only denominator, and that state is reachable only by
   * passing a revenue of zero on purpose. Refusing to model it would make
   * those guards unreachable and their tests untestable. The screening layer
   * applies the stricter rule, because a zero typed into a form is data entry
   * rather than an instruction — see `countImpossibleZero` in materialInputs.
   */
  const unmeasured = unmeasuredInputs(deal, { countImpossibleZero: false });

  if (!modellable || N === 0 || baseProjectCost <= 0 || unmeasured.length) {
    return degenerateResult({
      scheduleMode,
      unmeasured,
      // The capital plan is an INPUT and is known even here; only the figures
      // that need a schedule are not. Reporting the line items as zero on a
      // deal whose land alone is a million dollars is the same conflation of
      // zero with unknown, pointed the other way. An input that is not a finite
      // number is not known either, so it passes through as null rather than as
      // the NaN that produced it.
      lineItems: {
        land: finite(land), hardCost: finite(hardCost), softCost: finite(softCost),
        ffe: finite(ffe), contingency: finite(contingency), landCarry: finite(landCarry),
        contingencyRate: finite(contingencyRate), financingCosts: finite(financingCosts),
      },
      baseProjectCost: finite(baseProjectCost),
      propertyTaxRate: finite(propertyTaxRate),
      // The equity commitment is a share of TOTAL project cost, and total
      // project cost needs the schedule this path never ran. It is genuinely
      // unknown here — unlike the budget lines above, which are inputs. The
      // loan commitment is the residual of an unknown, so it is unknown too.
      equityCommitment: null,
      loanCommitment: null,
      interestRate: finite(interestRate),
      loanTerm: finite(loanTerm),
      // Pure pass-through inputs, echoed unchanged on the normal path and
      // therefore known here too — the same rule the budget lines above follow.
      exitCapRate: finite(exitCapRate),
      leaseUpMonths: finite(leaseUpMonths),
      capexReserveAnnual: finite(capexReserveAnnual),
      expenseRecoveryRate: finite(expenseRecoveryRate),
      a, C: finite(C), N: finite(N),
    });
  }

  const stabilizedOcc = Math.max(0.01, 1 - vacancyRate / 100);

  // The occupancy the FIXED operating budget is anchored to: the firm's house
  // vacancy for the property type, never the deal's own.
  //
  // The fixed share of an operating budget is the roof, the insurance, the
  // property manager and the payroll. None of them get cheaper because the
  // analyst typed a higher vacancy number, and anchoring them to the deal's
  // vacancy said they did — permanently, at every month of the hold. A building
  // underwritten at 15% budgeted 15% less fixed cost than the identical
  // building at 5%, and on the Sensitivity screen dragging vacancy up
  // understated the NOI hit because 70% of the expense line obligingly fell
  // with it. Anchoring to the house vacancy keeps `operatingExpenseRatio`
  // meaning what the market quotes — a ratio struck on effective gross income
  // at house-standard occupancy — leaves every deal sitting AT its house
  // vacancy bit-for-bit unchanged, and lets a vacancy sensitivity bite the
  // fixed cost the way reality does.
  //
  // An unrecognised property type has no house vacancy of its own; firmDefault
  // falls back to the firm-wide figure, and the final `?? 5` covers a defaults
  // set that has lost even that. What it must never fall back to is
  // `vacancyRate`, which is the deal's own number and would reinstate the bug
  // on exactly the deals that escape the type table.
  const houseVacancyRate = firmDefault('vacancyRate', propertyType) ?? 5;
  const houseOcc = Math.max(0.01, 1 - houseVacancyRate / 100);

  /**
   * Monthly operating expense at an occupancy, given the budget at 100%.
   *
   * Fixed share x house occupancy, plus variable share x ACTUAL occupancy. The
   * variable share is measured against the same house occupancy the base is
   * struck on, which is what makes the variable cost per point of occupancy a
   * constant of the asset rather than of the vacancy forecast. At the house
   * vacancy, running at stabilised occupancy, this returns
   * `atFullOccupancy x stabilizedOcc` — the figure the previous convention
   * produced — to within a unit in the last place. The reassociation from
   * `x*s*((1-v)+v*o/s)` to `x*((1-v)*s+v*o)` moves a handful of monthly figures
   * by ~1e-11 dollars; the tests assert it to six decimals, which is where the
   * claim is honest. "Bit-for-bit" would not be.
   */
  /**
   * WHETHER THE EXPENSE RATIO IS ALREADY AN ACTUAL.
   *
   * `variableOpexShare` exists because some operating cost falls away with the
   * tenants. That is right for a figure BUDGETED at full occupancy and wrong
   * for one taken off a T-12: a trailing-twelve expense already happened, at
   * the occupancy the building actually ran, so adjusting it for occupancy
   * again discounts a cost that has been paid.
   *
   * Ten real prospects underwritten off T-12s came out 1 to 4 percent above
   * the sponsor's own NOI, in the same direction on all ten, and this was the
   * gap. Reconstructing their expense figures settled the convention: the keyed
   * ratio is struck on GROSS POTENTIAL revenue and charged IN FULL, which comes
   * back within about 2% on seven of the ten.
   *
   * SO THE MULTIPLIER IS 1, NOT `houseOcc`. The first attempt at this set
   * `variableOpexShare` to 0, which does not remove the occupancy adjustment —
   * it replaces the deal's occupancy with the FIRM's, because the formula is
   * `atFullOccupancy x ((1 - v) x houseOcc + v x occ)`. On a building 61% let
   * that moved NOI 14% the wrong way. An actual expense is charged whole.
   *
   * The default follows the schedule: a stabilised acquisition carrying a keyed
   * in-place revenue IS a T-12 underwriting. `operatingExpenseIsActual: false`
   * turns it off, and `operating.opexBasis` states which convention produced a
   * figure rather than leaving a reader to infer it from the number.
   */
  const trailingBasis = isStabilisedAcquisition
    && (deal.inPlaceRevenue ?? overrides.inPlaceRevenue ?? deal.assumptions?.inPlaceRevenue) != null;
  const expenseIsActual = deal.operatingExpenseIsActual ?? trailingBasis;
  const opexBasis = deal.operatingExpenseIsActual !== undefined
    ? (expenseIsActual ? 'actual, stated' : 'budgeted, stated')
    : (expenseIsActual ? 'actual' : 'budgeted');

  const opexAt = (atFullOccupancy, occ) => (expenseIsActual
    ? atFullOccupancy
    : atFullOccupancy * ((1 - a.variableOpexShare) * houseOcc + a.variableOpexShare * occ));

  // In-place income during the renovation period, on the SAME definition of NOI
  // the operating schedule and the going-in cap rate use: net of operating
  // expense, property tax, capital reserves and occupancy-scaled recoveries.
  //
  // Netting opex alone credited the renovation months with income the asset
  // does not earn. Two things followed. That income serviced construction
  // interest it could not actually service, so less interest was capitalised,
  // basis was understated and every return measured against it was flattered.
  // And it put two figures 312 bps apart — 8.20% here against a 5.08% going-in
  // cap rate on Alamo Ridge — into the same exported row, on the same basis,
  // describing the same income. `goingInNOI` below IS this figure: they
  // reconcile by construction now, not by a reader's arithmetic.
  //
  // Tax is struck on the acquisition basis rather than on total project cost.
  // The renovation capital has not been spent yet, and total project cost is
  // not known until the interest reserve that this figure feeds has finished
  // accumulating — charging it here would be circular as well as wrong.
  const hasInPlaceIncome = constCfg.hasInPlaceIncome;
  // On a stabilised acquisition the in-place income IS the income underwritten:
  // the gross revenue field is what the buyer is purchasing, not a stabilised
  // figure to be reached after a lease-up that does not happen. Defaulting it
  // to zero is what reported "no in-place revenue is underwritten" on deals
  // whose revenue had been keyed in.
  //
  // An explicitly supplied value always wins, including an explicit zero — an
  // acquisition bought vacant is a real deal and must not have income invented
  // for it. `a.inPlaceRevenue` cannot express that, because its own default is
  // zero, so the raw inputs are read here instead.
  const inPlaceRevenueInput = deal.inPlaceRevenue
    ?? overrides.inPlaceRevenue
    ?? deal.assumptions?.inPlaceRevenue;
  const inPlaceRevenueDefault = isStabilisedAcquisition
    ? grossRevenue
    : DEFAULT_ASSUMPTIONS.inPlaceRevenue;
  const inPlaceRevenue = hasInPlaceIncome
    ? Math.max(0, inPlaceRevenueInput ?? inPlaceRevenueDefault)
    : 0;
  // In-place rent against gross potential rent is the occupancy already let.
  const inPlaceOcc = grossRevenue > 0 ? Math.min(1, inPlaceRevenue / grossRevenue) : 0;
  // Through `opexAt`, the SAME function `operatingMonth` below uses. Not struck
  // on in-place revenue: a part-let building is not proportionally cheaper to
  // run.
  //
  // Sharing the function is what makes the two definitions one definition, and
  // it is why the house-vacancy anchor had to land on both at once. The
  // renovation months once grossed the fixed component to 100% occupancy while
  // the operating months budgeted it at stabilised occupancy — the same asset,
  // rent roll and occupancy reading 3.7% apart on opex, 26 bps of it landing in
  // the going-in cap rate this figure is exported as. Two conventions written
  // out twice is how that happened; one function is how it stays fixed.
  const inPlaceOpex = hasInPlaceIncome
    ? opexAt(grossRevenue * (operatingExpenseRatio / 100), inPlaceOcc)
    : 0;
  // A stated bill is the bill here too, so the going-in cap and the operating
  // schedule cannot be struck on two different tax figures. Absent one, the
  // basis stays the purchase price: during a renovation the improvement has not
  // been made, so it has not been assessed either.
  // The SAME rule as taxAt(): a tax the keyed ratio is already carrying must not
  // be charged again here. Without this gate the in-place path kept billing it,
  // so `propertyTaxInOpex` moved the stabilised NOI and left the going-in NOI
  // untouched — one deal reporting two different conventions.
  const inPlaceTax = hasInPlaceIncome && !propertyTaxInOpex
    ? (propertyTaxAnnual ?? (assessedValueInput ?? land) * (propertyTaxRate / 100))
    : 0;
  // Vacant space has nobody to bill, so recoveries scale with what is let.
  const inPlaceRecoveries = (inPlaceOpex + inPlaceTax) * expenseRecoveryRate * inPlaceOcc;
  const inPlaceReserve = hasInPlaceIncome ? capexReserveAnnual : 0;
  // A renovation asset carries its tax bill and its fixed operating cost
  // whether or not anything is let, so this is negative on a deal bought empty.
  // That is the charge the schedule was previously not making.
  const inPlaceNOI =
    inPlaceRevenue + inPlaceRecoveries - inPlaceOpex - inPlaceTax - inPlaceReserve;
  const inPlaceMonthlyNoi = inPlaceNOI / 12;

  // The renovation months report the SAME line items the operating months do,
  // not an aggregate NOI on its own. rollUpAnnual sums each component key, so a
  // month carrying `noi` alone produced a year-one row whose NOI was net of a
  // $702,000 property tax bill printed as $0 in the Tax column beside it. The
  // IC memo's annual cash flow table renders exactly those columns, and the row
  // footed on none of the four repositioning deals.
  const inPlaceLines = {
    gpr: hasInPlaceIncome ? grossRevenue / 12 : 0,
    occ: inPlaceOcc,
    egi: inPlaceRevenue / 12,
    recoveries: inPlaceRecoveries / 12,
    opex: inPlaceOpex / 12,
    tax: inPlaceTax / 12,
    reserve: inPlaceReserve / 12,
  };

  // Cost draw schedule: land at closing, everything else straight-line across
  // the construction period. (An S-curve is more realistic; straight-line is
  // the conservative, auditable default and is overridable via `drawSchedule`.)
  // The land carry draws with the spread costs because the tax accrues month by
  // month across the build — funding it at closing would charge interest on a
  // bill that has not been rendered yet.
  const spreadCost = hardCost + softCost + ffe + contingency + landCarry;
  const costAt = (i) => {
    // Land and financing costs are incurred at closing; everything else draws
    // straight-line across the construction period. With no construction
    // period there is no draw loop at all — that case is funded at closing,
    // below, rather than by a branch here that nothing would ever call.
    let c = i === 0 ? land + financingCosts : 0;
    if (i < C) c += spreadCost / C;
    return c;
  };

  // Construction period ------------------------------------------------------
  /**
   * Draw the construction budget against one capital plan.
   *
   * Pure in its inputs, because the equity commitment it is handed is itself
   * solved from what it returns (see the fixed point below).
   */
  const drawConstruction = (equityCommitment, loanCommitment) => {
    const months = [];
    let loanBalance = 0;
    let loanDrawn = 0;
    let equityDrawn = 0;
    let capitalizedInterest = 0;

    for (let i = 0; i < C; i++) {
      const cost = costAt(i);
      const interest = loanBalance * monthlyRate;
      const netOpsCash = inPlaceMonthlyNoi - interest;

      let need = cost;
      let equityThisMonth = Math.min(need, Math.max(0, equityCommitment - equityDrawn));
      need -= equityThisMonth;
      const loanThisMonth = Math.min(need, Math.max(0, loanCommitment - loanDrawn));
      need -= loanThisMonth;
      if (need > 1e-9) equityThisMonth += need; // budget overrun falls to equity

      equityDrawn += equityThisMonth;
      loanDrawn += loanThisMonth;
      loanBalance += loanThisMonth;

      // Interest shortfall is capitalised (the interest reserve); surplus
      // in-place income is distributed.
      let distribution = 0;
      if (netOpsCash < 0) {
        loanBalance += -netOpsCash;
        capitalizedInterest += -netOpsCash;
      } else {
        distribution = netOpsCash;
      }

      // Cash actually paid to the lender. A month whose NOI is negative pays
      // nothing and capitalises all of it — which the loanBalance branch above
      // already does correctly. Unclamped, `min(noi, interest)` reported a
      // NEGATIVE debt service on any asset bought empty: the Cash Flow screen
      // renders the line negated and printed +$18,408 of debt service as an
      // inflow, and rollUpAnnual netted six such months against the six real
      // ones, so the IC memo's year-one debt service read $12.1K against the
      // $122.6K actually charged.
      const debtService = Math.max(0, Math.min(inPlaceMonthlyNoi, interest));

      months.push({
        index: i,
        phase: 'construction',
        cost,
        ...inPlaceLines,
        noi: inPlaceMonthlyNoi,
        interest,
        debtService,
        equityDraw: equityThisMonth,
        loanBalance,
        // NOI less the debt service actually paid, the same definition the
        // operating months use, so the statement foots down the column. Any
        // shortfall is funded by the loan (`capitalizedInterest` above), not by
        // equity — which is why the equity flow below is the distribution, not
        // this figure.
        cashFlow: inPlaceMonthlyNoi - debtService,
        equityFlow: distribution - equityThisMonth,
      });
    }
    return { months, loanBalance, loanDrawn, equityDrawn, capitalizedInterest };
  };

  // The equity commitment is `downPayment` of TOTAL project cost — the number
  // the loan-to-cost covenant is tested against — not of base cost.
  //
  // Struck on base cost, the residual loan lands above the limit by the whole
  // interest reserve: the permanent balance is 70% of base PLUS the capitalised
  // interest, over a total that is base PLUS the same interest, which exceeds
  // 70% by construction on every deal with a reserve. Houston Express Tunnel
  // and Dallas Office TI both raised an LTC flag at 70.89% on a 30% equity
  // cheque, and neither was over-levered — the equity was simply struck on a
  // base that is not what the covenant measures. Now
  // `permanentLoanBalance / totalProjectCost` is exactly `1 - downPayment/100`.
  //
  // It is a fixed point rather than a formula because capitalised interest
  // depends on the split (equity draws first, so more equity means a smaller
  // balance accruing) and the split depends on capitalised interest. On any
  // ordinary deal the feedback is negative and weak — about -1.5% per pass — so
  // simple iteration lands on the cent within three or four.
  //
  // But the map is DECREASING, and a decreasing map can cycle instead of
  // converge. It does: when the target exceeds base cost it clamps to
  // all-equity, which capitalises no interest, which throws the target straight
  // back down to `base x share`, which capitalises the full reserve again. That
  // is an exact period-2 orbit, and plain iteration escapes it only by running
  // out of passes — returning whichever end of the cycle the parity landed on,
  // with no caller able to tell. A 40% rate over a 120-month build reported
  // 94.6% LTC on a 30% equity cheque, and flipping the pass cap from 24 to 23
  // reported 0.0% on the same deal. It needs extreme inputs, and it failed
  // silently when it got them, which is the part that mattered.
  //
  // So: iterate while it is working, and fall back to BISECTION when it is not.
  // The residual `f(e) - e` is strictly decreasing — `f` falls with `e` and
  // `-e` obviously does — so it has exactly one root and a bracket cannot lie
  // about it. Same reason `irr()` bisects rather than using Newton-Raphson: a
  // guaranteed answer beats a fast one that can wander off.
  const EQUITY_BASIS_MAX_PASSES = 24;
  const EQUITY_BASIS_TOLERANCE = 1e-9; // dollars
  const equityTargetFor = (drawResult) => Math.min(
    baseProjectCost,
    Math.max(0, (baseProjectCost + drawResult.capitalizedInterest) * equityShare),
  );

  let equityCommitment = baseProjectCost * equityShare;
  let loanCommitment = baseProjectCost - equityCommitment;
  let draw = drawConstruction(equityCommitment, loanCommitment);
  let equityBasisConverged = false;
  for (let pass = 0; pass < EQUITY_BASIS_MAX_PASSES; pass++) {
    const next = equityTargetFor(draw);
    if (Math.abs(next - equityCommitment) < EQUITY_BASIS_TOLERANCE) {
      equityBasisConverged = true;
      break;
    }
    equityCommitment = next;
    loanCommitment = baseProjectCost - equityCommitment;
    draw = drawConstruction(equityCommitment, loanCommitment);
  }

  if (!equityBasisConverged && baseProjectCost > 0) {
    // g(0) >= 0 and g(base) = base x share - base < 0 for any share below 1, so
    // the bracket is [0, base] by construction and needs no expansion.
    let lo = 0;
    let hi = baseProjectCost;
    for (let i = 0; i < 80 && hi - lo > EQUITY_BASIS_TOLERANCE; i++) {
      const mid = (lo + hi) / 2;
      const midDraw = drawConstruction(mid, baseProjectCost - mid);
      if (equityTargetFor(midDraw) - mid >= 0) lo = mid; else hi = mid;
    }
    equityCommitment = (lo + hi) / 2;
    loanCommitment = baseProjectCost - equityCommitment;
    draw = drawConstruction(equityCommitment, loanCommitment);
    // A share of exactly 100% has no root strictly inside the bracket; anything
    // else does, and 80 halvings of a project budget is far past the cent.
    equityBasisConverged = Math.abs(equityTargetFor(draw) - equityCommitment)
      < Math.max(EQUITY_BASIS_TOLERANCE, baseProjectCost * 1e-12);
  }

  const months = draw.months;
  let loanDrawn = draw.loanDrawn;
  let loanBalance = draw.loanBalance;
  const capitalizedInterest = draw.capitalizedInterest;

  // Closing-only funding. The draw loop above runs `for (i = 0; i < C; i++)`,
  // so a project with no construction period never enters it: without this the
  // budget is never funded, no equity is drawn, the permanent balance is zero
  // and the schedule shows an asset acquired for free. The split is the same
  // one the loop applies — equity first, then the loan, overrun to equity.
  let closingEquityDraw = 0;
  let closingCost = 0;
  if (C === 0 && baseProjectCost > 0) {
    closingCost = baseProjectCost;
    closingEquityDraw = Math.min(baseProjectCost, Math.max(0, equityCommitment));
    loanDrawn = Math.min(baseProjectCost - closingEquityDraw, Math.max(0, loanCommitment));
    const overrun = baseProjectCost - closingEquityDraw - loanDrawn;
    if (overrun > 1e-9) closingEquityDraw += overrun;
    loanBalance = loanDrawn;
  }

  const totalProjectCost = baseProjectCost + capitalizedInterest;
  const permanentLoanBalance = loanBalance;
  const payment = amortizingPayment(permanentLoanBalance, interestRate / 100, loanTerm);

  // Operating period ---------------------------------------------------------
  /** Projected operating figures `t` months after completion. */
  /**
   * The annual tax bill in operating year `yr`, on whichever of the three
   * statements above the deal supplied. One function, so the schedule, the
   * break-even and the stabilised outgoings cannot drift onto different bases.
   *
   * The dollar bill escalates too: a stated assessment is a fact about this
   * year, not a promise about the next five.
   */
  const assessedBasis = assessedValueInput ?? totalProjectCost;
  const taxAt = (yr) => {
    // Tax inside the keyed ratio is charged THROUGH that ratio. Charging it
    // again here would bill the same cost twice.
    if (propertyTaxInOpex) return 0;
    return propertyTaxAnnual !== null
      ? propertyTaxAnnual * Math.pow(1 + a.assessmentGrowth, yr)
      : assessedBasis * Math.pow(1 + a.assessmentGrowth, yr) * (propertyTaxRate / 100);
  };

  const operatingMonth = (t) => {
    const yr = t / 12;
    const gpr = (grossRevenue / 12) * Math.pow(1 + a.rentGrowth, yr);
    const occ =
      leaseUpMonths > 0 && t < leaseUpMonths
        ? a.initialOccupancy + (stabilizedOcc - a.initialOccupancy) * ((t + 1) / leaseUpMonths)
        : stabilizedOcc;
    const egi = gpr * occ;

    // Opex is budgeted off the potential revenue base and then flexed by
    // occupancy through `opexAt`. Applying the ratio to actual EGI would make a
    // half-empty building look half as expensive to run.
    const opexAtFullOccupancy =
      (grossRevenue / 12) * (operatingExpenseRatio / 100) * Math.pow(1 + a.expenseGrowth, yr);
    const opex = opexAt(opexAtFullOccupancy, occ);

    const tax = taxAt(yr) / 12;
    const reserve = (capexReserveAnnual / 12) * Math.pow(1 + a.expenseGrowth, yr);

    // Expense reimbursements. Under NNN and NN leases the tenant repays
    // operating cost and property tax pro rata to occupied space — without
    // this an industrial or retail deal in Texas, where tax runs 2.3-2.8% of
    // basis, cannot be modelled at all. Recoveries scale with occupancy:
    // vacant space has nobody to bill, and the landlord eats its share.
    const recoveries = (opex + tax) * expenseRecoveryRate * occ;

    return {
      gpr, occ, egi, recoveries, opex, tax, reserve,
      opexAtFullOccupancy,
      noi: egi + recoveries - opex - tax - reserve,
    };
  };

  let balance = permanentLoanBalance;
  for (let t = 0; t < N; t++) {
    // The full-occupancy expense budget is a break-even input, not a line in
    // the schedule; keeping it out of months[] keeps the reported cash flow
    // statement to the figures that actually happen.
    const { opexAtFullOccupancy, ...m } = operatingMonth(t);
    const interest = balance * monthlyRate;
    let debtService;
    if (t < interestOnlyMonths) {
      debtService = interest;
    } else {
      debtService = Math.min(payment, balance + interest);
      balance = Math.max(0, balance + interest - debtService);
    }
    const cashFlow = m.noi - debtService;
    const equityDraw = t === 0 ? closingEquityDraw : 0;
    months.push({
      index: C + t,
      phase: t < leaseUpMonths ? 'lease-up' : 'stabilized',
      cost: t === 0 ? closingCost : 0,
      ...m,
      interest,
      debtService,
      equityDraw,
      loanBalance: balance,
      cashFlow,
      equityFlow: cashFlow - equityDraw,
    });
  }

  // Exit ---------------------------------------------------------------------
  // Priced off forward 12-month NOI, i.e. what a buyer underwrites at closing.
  let forwardNoi = 0;
  for (let t = N; t < N + 12; t++) forwardNoi += operatingMonth(t).noi;

  const grossSalePrice = exitCapRate > 0 ? forwardNoi / (exitCapRate / 100) : totalProjectCost;
  const costOfSale = grossSalePrice * a.costOfSalePct;
  const loanPayoff = balance;
  const netSaleProceeds = grossSalePrice - costOfSale - loanPayoff;

  const last = months[months.length - 1];
  last.saleGross = grossSalePrice;
  last.saleCost = costOfSale;
  last.loanPayoff = loanPayoff;
  last.netSaleProceeds = netSaleProceeds;
  last.equityFlow += netSaleProceeds;

  // Derived metrics ----------------------------------------------------------
  const equityFlows = months.map((m) => m.equityFlow);
  const unleveredFlows = months.map((m) => m.noi - m.cost);
  unleveredFlows[unleveredFlows.length - 1] += grossSalePrice - costOfSale;

  // Solved with the uniqueness evidence attached. A hold that flips negative
  // after distributions have started — a lease-up month behind an interest-only
  // period that has just ended, a mid-hold capital call — gives the series more
  // than one sign change, and the rate below is then whichever root the bracket
  // caught. It is still A rate that zeroes the NPV; it is not THE deal return,
  // and `returns.irrDiagnostics` is where a surface reads that.
  const leveredSolve = irrWithDiagnostics(equityFlows);
  const unleveredSolve = irrWithDiagnostics(unleveredFlows);
  const leveredIRR = annualize(leveredSolve.rate);
  const unleveredIRR = annualize(unleveredSolve.rate);

  const inflows = equityFlows.filter((f) => f > 0).reduce((s, f) => s + f, 0);
  const outflows = -equityFlows.filter((f) => f < 0).reduce((s, f) => s + f, 0);
  const equityMultiple = outflows > 0 ? inflows / outflows : null;

  /**
   * The most equity ever at risk — measured BEFORE the same month's income.
   *
   * The equity cheque is wired at closing and the month's cash is collected
   * across the month that follows it. `equityFlow` nets both into one period,
   * so summing it reports the peak net of income that had not been received
   * when the money went in. On a schedule whose first month earns nothing —
   * ground-up, or an acquisition leasing up from empty — the two agree, which
   * is why this went unnoticed: a stabilised acquisition earns from month 0,
   * and the netted figure came out BELOW the closing cheque it had just
   * written. Peak equity understating equity at risk is the wrong direction
   * for a number read as downside.
   *
   * `equityFlow = cashFlow - equityDraw`, so the month's inflow is their sum.
   */
  let peakEquity = 0;
  let outstanding = 0;
  for (const m of months) {
    outstanding += m.equityDraw;
    peakEquity = Math.max(peakEquity, outstanding);
    outstanding -= (m.equityFlow + m.equityDraw);
  }

  // Stabilised year: the first full 12 months at stabilised occupancy.
  const stabStart = Math.min(leaseUpMonths, Math.max(0, N - 12));
  let stabilizedNOI = 0;
  let stabilizedDebtService = 0;
  let stabilizedGPR = 0;
  // Break-even measures cost at full occupancy, so this is the accumulator the
  // stabilised window keeps; the schedule's own opex is on months[].
  let stabilizedOpexAtFullOccupancy = 0;
  let stabilizedTax = 0;
  let stabilizedReserve = 0;
  let occupancySum = 0;
  for (let t = stabStart; t < stabStart + 12; t++) {
    const projected = operatingMonth(t);
    stabilizedNOI += projected.noi;
    stabilizedGPR += projected.gpr;
    stabilizedOpexAtFullOccupancy += projected.opexAtFullOccupancy;
    stabilizedTax += projected.tax;
    stabilizedReserve += projected.reserve;
    occupancySum += projected.occ;
    const m = months[C + t];
    stabilizedDebtService += m ? m.debtService : payment;
  }
  // Averaged over the same window as every other stabilised figure. A short
  // hold can leave that window still leasing up, and reporting the input
  // occupancy there would overstate the cushion over break-even.
  const stabilizedOccupancy = occupancySum / 12;

  // Break-even occupancy: where revenue exactly covers cash outgoings.
  //
  // Cost and revenue are both struck at FULL occupancy. The schedule budgets
  // opex against effective income — an expense ratio is quoted that way — so
  // its stabilised opex shrinks as the vacancy assumption rises. Pricing that
  // shrunken budget against revenue at 100% mixes two occupancy bases, and the
  // metric then FALLS as vacancy rises: the same building, rents and debt reads
  // safer the emptier it is underwritten, and the covenant flag goes quiet on
  // exactly the deals that need it. Grossing opex to 100% makes break-even a
  // property of the asset's cost structure and its debt, independent of the
  // vacancy forecast — which is what the cushion against underwritten
  // occupancy is for — and is the conservative reading a credit committee
  // tests, since operating cost does not leave with the tenants.
  //
  // Expense reimbursements belong in the denominator, because under NNN they
  // are revenue that arrives with occupancy. The two alternatives both break on
  // the 642,000 SF industrial sample, an asset covering 1.36x: omitting them
  // reads 1.25, a break-even above full occupancy; netting them out of the
  // numerator reads 0.69, because that credits at 100% a revenue stream nobody
  // is there to pay. In the denominator they are 0.80, and for a gross-lease
  // type the recovery rate is zero and the term disappears.
  const recoveryPotential = (stabilizedOpexAtFullOccupancy + stabilizedTax) * expenseRecoveryRate;
  const grossPotentialRevenue = stabilizedGPR + recoveryPotential;
  const stabilizedOutgoings =
    stabilizedOpexAtFullOccupancy + stabilizedTax + stabilizedReserve + stabilizedDebtService;
  // No potential rent means there is no occupancy to solve for. Reimbursement
  // potential alone would otherwise report a break-even for a net-leased
  // building with nothing to let, because tax is charged on basis either way.
  const breakEvenOccupancy = stabilizedGPR > 0 ? stabilizedOutgoings / grossPotentialRevenue : null;

  // Going-in cap rate — NOT yield on cost, and not interchangeable with it.
  // This prices the income already in place against what is paid for it; yield
  // on cost prices stabilised income against everything spent to get there. A
  // ground-up deal has no in-place income, so the number does not exist and
  // must read n/a rather than borrow the stabilised figure.
  //
  // The basis is the purchase price. Construction draws are excluded even
  // though the first of them lands in month zero: renovation spend buys the
  // stabilised income, not the income already in place, and folding it in would
  // turn this into a second yield-on-cost. Loan fees are excluded because this
  // is a property-level, unlevered yield — including them makes it move with
  // the capital structure and levies property tax on lender fees.
  const acquisitionBasis = land > 0 ? land : null;
  // WHY the rate is missing, decided once here rather than re-derived by each
  // surface. Three different facts about a deal collapse to the same null, and
  // a surface guessing between them printed "a ground-up deal has no going-in
  // yield" on a tenant-improvement deal and on an acquisition with $3.4m of
  // in-place income whose purchase price was simply blank.
  let goingInCapUnavailable = null;
  if (!constCfg.hasInPlaceIncome) goingInCapUnavailable = 'ground-up';
  else if (!(inPlaceRevenue > 0)) goingInCapUnavailable = 'no-in-place-income';
  else if (acquisitionBasis === null) goingInCapUnavailable = 'no-acquisition-basis';
  else if (!(grossRevenue > 0)) goingInCapUnavailable = 'no-revenue-base';

  // The in-place NOI the renovation schedule itself charges, not a parallel
  // derivation of it. Tax and reserves are netted, on the definition the
  // STABILISED operating schedule uses: a going-in cap gross of a 2.81% Houston
  // tax bill overstates the yield by most of 200 bps, which is exactly the kind
  // of error reporting this number separately is meant to prevent. Because the
  // schedule and this figure are now the same quantity, months[].noi during the
  // renovation period annualises to it exactly.
  // The NOI and the RATE fail separately. A tenant-improvement deal bought
  // empty has a perfectly knowable in-place NOI — Dallas Office TI carries
  // -$220,890 of tax, fixed opex and reserves — and reporting it as n/a beside
  // IRR and profit cells that do reflect that carry is the same-row divergence
  // this metric exists to close. What it does not have is a cap RATE: a
  // pricing multiple struck on negative income is not a yield, and the reason
  // it is missing is stated on `goingInCapUnavailable`.
  const goingInNOI = hasInPlaceIncome ? inPlaceNOI : null;
  const goingInCapRate =
    goingInCapUnavailable === null ? goingInNOI / acquisitionBasis : null;

  const yieldOnCost = totalProjectCost > 0 ? stabilizedNOI / totalProjectCost : null;
  const developmentSpreadBps =
    yieldOnCost !== null ? (yieldOnCost - exitCapRate / 100) * 10000 : null;
  const stabilizedDSCR = stabilizedDebtService > 0 ? stabilizedNOI / stabilizedDebtService : null;
  const debtYield = permanentLoanBalance > 0 ? stabilizedNOI / permanentLoanBalance : null;

  // Minimum DSCR across any rolling operating year, and separately across any
  // rolling year from stabilization onward — the window a covenant governs.
  let minDSCR = null;
  let minStabilizedDSCR = null;
  for (let t = 0; t + 12 <= N; t++) {
    let n = 0;
    let d = 0;
    for (let k = t; k < t + 12; k++) { n += months[C + k].noi; d += months[C + k].debtService; }
    if (d > 0) {
      const v = n / d;
      minDSCR = minDSCR === null ? v : Math.min(minDSCR, v);
      if (t >= stabStart) minStabilizedDSCR = minStabilizedDSCR === null ? v : Math.min(minStabilizedDSCR, v);
    }
  }

  const profit = equityFlows.reduce((s, f) => s + f, 0);

  return {
    months,
    annual: rollUpAnnual(months),
    assumptions: { ...a, leaseUpMonths, interestOnlyMonths, propertyTaxRate, capexReserveAnnual, expenseRecoveryRate },
    budget: {
      land, hardCost, softCost, ffe, contingency, contingencyRate, landCarry, financingCosts,
      baseProjectCost, capitalizedInterest, totalProjectCost,
      lines: [
        { key: 'land',           label: 'Land & acquisition',   amount: land },
        // Next to the land it is charged on, and named, so a reader can see
        // that a Harris County build at 2.81% carries a different load from a
        // Miami-Dade one at 1.02% — which a flat soft cost percentage hid.
        { key: 'landCarry',      label: 'Land carry (property tax)', amount: landCarry },
        { key: 'hardCost',       label: 'Hard cost',            amount: hardCost },
        { key: 'softCost',       label: 'Soft cost',            amount: softCost },
        { key: 'ffe',            label: 'FF&E and amenities',   amount: ffe },
        { key: 'contingency',    label: 'Contingency',          amount: contingency },
        { key: 'financingCosts', label: 'Financing costs',      amount: financingCosts },
        { key: 'interestReserve',label: 'Interest reserve',     amount: capitalizedInterest },
      ].filter((l) => l.amount > 0),
    },
    financing: {
      equityCommitment, loanCommitment, permanentLoanBalance,
      interestRate, loanTerm,
      monthlyPayment: payment, annualDebtService: payment * 12,
      // Measured as the permanent balance against total project cost, on the
      // same basis the debt sizer and the covenant test use. Measuring the
      // commitment against base cost instead omits capitalised interest from
      // both sides and reports 70.0% on a deal funded at 70.9%: the interest
      // reserve is borrowed money, and it is spent on the project.
      ltc: totalProjectCost > 0 ? permanentLoanBalance / totalProjectCost : null,
      gpCoInvest: Number.isFinite(gpCoInvestShare) ? equityCommitment * gpCoInvestShare : null,
      lpEquity: Number.isFinite(gpCoInvestShare) ? equityCommitment * (1 - gpCoInvestShare) : null,
      // The deal did not ask for constrained sizing, so there is nothing to
      // honour and no sizing result. Both facts are stated: a caller must not
      // have to reach back to the deal record to tell "did not ask" from
      // "asked, and it could not be done".
      sizingRequested: false,
      sizing: null,   // populated only on the sizeDebtToConstraints path
      // Whether the equity-basis solve actually landed. False means the figures
      // above are the best available answer and not a solved one, and no
      // surface may present the leverage as the deal's stated leverage. It was
      // previously not reported at all, on the argument that a failure would
      // trip the LTC tests — it does not, because the tests only cover deals
      // where it succeeds.
      equityBasisConverged,
    },
    exit: { forwardNoi, grossSalePrice, costOfSale, loanPayoff, netSaleProceeds, exitCapRate },
    returns: {
      leveredIRR, unleveredIRR, equityMultiple, peakEquity, profit,
      totalEquityInvested: outflows, totalDistributions: inflows,
      // Whether each IRR above is PROVABLY the only rate that zeroes the NPV.
      // `uniquenessGuaranteed: true` is a guarantee — one sign change, so
      // Descartes' rule bounds the roots at one and the figure IS the return.
      // `false` withdraws the guarantee; it does NOT claim several roots exist,
      // and a surface that says "there are several returns" would be wrong on
      // every sample deal that trips this (all three have exactly one real
      // IRR — checked by scanning for a second root, not by assuming).
      //
      // So the honest reading of `false` is: this figure was not proved unique,
      // and a reader who needs it to be should look at the flow series. That is
      // worth surfacing quietly beside the number; it is not a warning, and a
      // surface must not dress it as one. `signChanges` is the evidence.
      irrDiagnostics: {
        levered: { signChanges: leveredSolve.signChanges, uniquenessGuaranteed: leveredSolve.uniquenessGuaranteed },
        unlevered: { signChanges: unleveredSolve.signChanges, uniquenessGuaranteed: unleveredSolve.uniquenessGuaranteed },
      },
    },
    operating: {
      stabilizedNOI, stabilizedDebtService, stabilizedOccupancy,
      grossPotentialRevenue, stabilizedOutgoings, breakEvenOccupancy,
      yieldOnCost, goingInCapRate, goingInNOI, acquisitionBasis, goingInCapUnavailable,
      developmentSpreadBps, stabilizedDSCR, minDSCR, minStabilizedDSCR, debtYield,
      stabilizationMonth: C + stabStart, interestOnlyMonths,
      // The tax the stabilised year actually carries, and the total expense
      // load including it. The ratio keyed on the form is EXCLUSIVE of tax, and
      // a reader who takes it for the whole load understates outgoings by the
      // entire tax bill — 2.81% of basis in Harris County. Reported beside the
      // ratio so the two cannot be confused.
      stabilizedPropertyTax: stabilizedTax,
      effectiveExpenseRatio: grossPotentialRevenue > 0
        ? (stabilizedOpexAtFullOccupancy + stabilizedTax) / grossPotentialRevenue
        : null,
      // True when the deal says it does not reassess on sale but supplies
      // neither a bill nor an assessed value. The carried-over assessment is a
      // fact about the seller; the figure above is struck on the price instead
      // and is therefore an upper bound, not the bill.
      propertyTaxBasisUnknown,
      /** 'billed' | 'assessed' | 'rate-on-cost' | 'in-opex' | 'unstated'. */
      propertyTaxStatus,
      /** Rent and other income, kept apart because the 1% rule tests only rent. */
      rentRevenue: Math.max(0, rentRevenue),
      otherIncome,
      /**
       * 'actual' | 'budgeted', with ', stated' where the deal said so outright.
       * An actual expense is charged whole; a budgeted one is adjusted for
       * occupancy through variableOpexShare.
       */
      opexBasis,
      expenseIsActual,
    },
    timeline: { constructionMonths: C, operatingMonths: N, leaseUpMonths, saleMonth: C + N - 1, mode: scheduleMode },
    // Empty on this path by construction: a model that ran had everything it
    // needed. Present so that `result.unmeasured` is always an array and no
    // caller has to know which return it got.
    unmeasured: [],
  };
}

function rollUpAnnual(months) {
  const years = [];
  for (let i = 0; i < months.length; i += 12) {
    const slice = months.slice(i, i + 12);
    const sum = (k) => slice.reduce((s, m) => s + (m[k] || 0), 0);
    years.push({
      year: Math.floor(i / 12) + 1,
      months: slice.length,
      partial: slice.length < 12,
      gpr: sum('gpr'),
      egi: sum('egi'),
      recoveries: sum('recoveries'),
      opex: sum('opex'),
      tax: sum('tax'),
      reserve: sum('reserve'),
      noi: sum('noi'),
      debtService: sum('debtService'),
      cashFlow: sum('cashFlow'),
      equityFlow: sum('equityFlow'),
      endingLoanBalance: slice[slice.length - 1]?.loanBalance ?? 0,
    });
  }
  return years;
}

function degenerateResult({
  lineItems, baseProjectCost, propertyTaxRate, equityCommitment, loanCommitment,
  interestRate, loanTerm, exitCapRate, leaseUpMonths, capexReserveAnnual,
  expenseRecoveryRate, a, C, N, scheduleMode = null, unmeasured = [],
}) {
  // Every figure that needs a schedule is unknown, not zero. This model is
  // marked `incomplete`, and a caller reading a confident 0 off it — no NOI, no
  // equity at risk, no profit — is reading a claim the engine never made.
  //
  // The rule applies to the debt and the exit as well, which it previously did
  // not. A permanent balance of 0 on an unmodelled deal is not "borrowed
  // nothing", it is "never drew a schedule": the loan commitment beside it is
  // whatever the equity share implies, and one surface papered over the
  // contradiction by testing `model.incomplete` before printing the balance —
  // which is the caller doing the engine's job. The same holds for the payment
  // that amortises that balance, the interest reserve that no draw loop
  // accumulated, the total cost that includes it, and every sale figure.
  const nulls = {
    leveredIRR: null, unleveredIRR: null, equityMultiple: null,
    peakEquity: null, profit: null, totalEquityInvested: null, totalDistributions: null,
    // No flow series was built, so whether its IRR would be unique is not a
    // fact this path established. `true` here would be an assertion
    // about a schedule that does not exist; the shape is kept so callers
    // reading `irrDiagnostics.levered.uniquenessGuaranteed` find null, not a crash.
    irrDiagnostics: {
      levered: { signChanges: null, uniquenessGuaranteed: null },
      unlevered: { signChanges: null, uniquenessGuaranteed: null },
    },
  };
  return {
    months: [], annual: [],
    // The normal path always carries these four; dropping them here returned
    // `undefined` — a third state beside the known/unknown doctrine this
    // function exists to state. All four are input- or config-derived and are
    // resolved before the early return, so they are known.
    assumptions: {
      ...a, propertyTaxRate, leaseUpMonths, capexReserveAnnual, expenseRecoveryRate,
    },
    budget: {
      ...lineItems,
      baseProjectCost,
      // Both need the construction schedule this path never ran.
      capitalizedInterest: null, totalProjectCost: null,
      // `lines` stays empty deliberately. It is a sources & uses schedule, and
      // every surface renders each line as a share of total development cost —
      // which is unknown here, so the shares would be unbounded rather than
      // merely missing. The amounts above are readable on their own; a table
      // apportioning them against nothing is not.
      lines: [],
    },
    financing: {
      equityCommitment, loanCommitment,
      permanentLoanBalance: null, interestRate, loanTerm,
      monthlyPayment: null, annualDebtService: null, ltc: null,
      // Shares of an equity commitment that is itself unknown here.
      gpCoInvest: null, lpEquity: null,
      sizingRequested: false, sizing: null,
    },
    exit: {
      forwardNoi: null, grossSalePrice: null, costOfSale: null,
      loanPayoff: null, netSaleProceeds: null,
      // A pure pass-through INPUT, echoed unchanged on the normal path. Nulling
      // it here is the mirror image of the budget-line bug directly above —
      // a known value reported as unknown — in the same function.
      exitCapRate,
    },
    returns: nulls,
    operating: {
      stabilizedNOI: null, stabilizedDebtService: null, stabilizedOccupancy: null,
      grossPotentialRevenue: null, stabilizedOutgoings: null, breakEvenOccupancy: null,
      yieldOnCost: null, goingInCapRate: null, goingInNOI: null, acquisitionBasis: null,
      stabilizedPropertyTax: null, effectiveExpenseRatio: null, propertyTaxBasisUnknown: false,
      propertyTaxStatus: null, opexBasis: null, expenseIsActual: null,
      rentRevenue: null, otherIncome: null,
      // An unmodelled deal has not established that any of the three specific
      // reasons applies, so the reason is unknown too rather than asserted.
      goingInCapUnavailable: null,
      developmentSpreadBps: null, stabilizedDSCR: null, minDSCR: null, minStabilizedDSCR: null,
      // Both are months into a schedule that was never built. Month 0 is the
      // closing, so a 0 here names a real month rather than an absent one.
      debtYield: null, stabilizationMonth: null, interestOnlyMonths: null,
    },
    // The construction and hold lengths ARE known — they are inputs, and one of
    // them being zero is why this path was taken. The lease-up and the sale
    // month are properties of a schedule that does not exist.
    // The mode is a property of the INPUTS — the works budget against the
    // price — so it is known even when no schedule could be built, and
    // reporting it as null here would make a caller branch on which return it
    // got rather than on what the deal is.
    timeline: {
      constructionMonths: C, operatingMonths: N, leaseUpMonths: null, saleMonth: null,
      mode: scheduleMode,
    },
    incomplete: true,
    // WHICH inputs were not measured, so a surface can name them rather than
    // printing a bare "n/a" that a reader reads as a tool failure.
    unmeasured,
  };
}

/**
 * Backwards-compatible flat metric bag for the existing UI.
 * New code should consume `runModel` directly.
 */
export function calculateMetrics(deal) {
  const r = runModel(deal);
  const pct = (x) => (x === null || x === undefined ? null : x * 100);
  return {
    // corrected / renamed
    totalProjectCost: r.budget.totalProjectCost,
    baseProjectCost: r.budget.baseProjectCost,
    capitalizedInterest: r.budget.capitalizedInterest,
    downPaymentAmount: r.financing.equityCommitment,
    loanAmount: r.financing.loanCommitment,
    permanentLoanBalance: r.financing.permanentLoanBalance,
    monthlyPayment: r.financing.monthlyPayment,
    annualDebtService: r.financing.annualDebtService,
    propertyTaxRate: r.assumptions.propertyTaxRate,
    noi: r.operating.stabilizedNOI,
    yieldOnCost: pct(r.operating.yieldOnCost),
    // There is deliberately no `capRate` key aliasing yield on cost. It was the
    // original mislabelling — a development yield presented as a cap rate — and
    // nothing reads it; keeping it would let a UI tile pick the wrong one back up.
    // The real cap rate, null for ground-up. Every rate in this flat bag is
    // percent-scaled, which is why break-even occupancy is not mirrored here:
    // it is a ratio, and two conventions under one shape is how a UI ends up
    // rendering 0.81 as "0.81%". Read it from model.operating instead.
    goingInCapRate: pct(r.operating.goingInCapRate),
    developmentSpreadBps: r.operating.developmentSpreadBps,
    dscr: r.operating.stabilizedDSCR,
    minDSCR: r.operating.minDSCR,
    minStabilizedDSCR: r.operating.minStabilizedDSCR,
    debtYield: pct(r.operating.debtYield),
    exitValue: r.exit.grossSalePrice,
    netSaleProceeds: r.exit.netSaleProceeds,
    // A deal with no cash flow year and a deal that has not been modelled are
    // different claims, and both used to come back as 0.
    cashFlow: r.annual.find((y) => y.cashFlow !== 0)?.cashFlow ?? null,
    cashOnCash: (() => {
      const firstYear = r.annual[r.timeline.constructionMonths >= 12 ? 1 : 0]?.cashFlow;
      if (!(r.financing.equityCommitment > 0) || firstYear === undefined) return null;
      return (firstYear / r.financing.equityCommitment) * 100;
    })(),
    leveredIRR: pct(r.returns.leveredIRR),
    unleveredIRR: pct(r.returns.unleveredIRR),
    annualizedReturn: pct(r.returns.leveredIRR),  // legacy key, now a real IRR
    equityMultiple: r.returns.equityMultiple,
    totalROI: r.returns.equityMultiple !== null ? (r.returns.equityMultiple - 1) * 100 : null,
    peakEquity: r.returns.peakEquity,
    profit: r.returns.profit,
    constructionTimeframe: r.timeline.constructionMonths,
    model: r,
  };
}
