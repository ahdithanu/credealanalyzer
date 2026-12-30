/**
 * Price the same deal against several term sheets, and say what each one costs.
 *
 * The engine already sizes A loan: `sizeDebt` runs the lender's three tests and
 * funds the smallest answer, and `sizeDebtToConstraints` solves the fixed point
 * between the loan, the interest reserve and the basis. What it does not do is
 * help anyone choose WHICH debt — and "what is the appropriate and correct
 * debt?" is a selection among quotes, not a calculation on one of them.
 *
 * So this module runs the model once per term sheet and lays the answers side
 * by side. It deliberately does NOT pick a winner. See `leaders` below.
 */

import { runModel, DEFAULT_DEBT_SIZING } from './finance.js';

/**
 * How a quoted rate behaves over the hold.
 *
 * `floating` is REPORTED, NOT MODELLED. The engine charges one rate for the
 * life of the loan, so a floating quote priced here is priced at today's index
 * and nothing more. Modelling it properly needs a forward curve and a cap
 * strike, neither of which this tool has, and pricing it as though it were
 * fixed would produce an IRR that reads like a return and is a snapshot.
 */
export const RATE_TYPE = {
  FIXED: 'fixed',
  FLOATING: 'floating',
};

/** The lender test that bound, in words a borrower can act on. */
export const CONSTRAINT_LABEL = {
  ltc: 'loan-to-cost',
  dscr: 'coverage',
  debtYield: 'debt yield',
};

/**
 * What a borrower is actually choosing between.
 *
 * These are axes, not a score. Proceeds and coverage pull in opposite
 * directions by construction — the loan that lends most is the loan with the
 * thinnest coverage — so a weighted blend of the two would be a number with no
 * referent, and whichever weights it used would be this module's opinion
 * wearing the deal's clothes.
 */
export const AXES = Object.freeze(['proceeds', 'equity', 'leveredIRR', 'dscr']);

/** Reasons a term sheet cannot be priced at all. */
export const UNPRICEABLE = {
  NO_RATE: 'no-rate',
  NO_TERM: 'no-term',
};

/**
 * Reasons a priced option's figures are not the whole story.
 *
 * There is deliberately no `sizing-not-honoured` member, although the engine
 * reports `honoured: false` and an earlier draft of this file qualified on it.
 * `honoured` is false only when NONE of the three lender tests can be
 * evaluated, and `resolveTermSheet` fills every limit it is not given from the
 * house credit box — so on this path at least the loan-to-cost test always
 * evaluates and the flag can never be false. A qualification that cannot fire
 * is a control that observes nothing, and it would have sat here reading clean
 * forever. `sizing.honoured` is carried on the option instead, as the engine's
 * own fact, and a test pins the invariant that makes the branch unnecessary —
 * so if the engine's contract changes, that test fails and says to restore it.
 */
export const NOT_MODELLED = {
  FLOATING_RATE: 'floating-rate',
  FEE_UNSETTLED: 'fee-unsettled',
  SIZING_UNCONVERGED: 'sizing-unconverged',
};

const FEE_MAX_PASSES = 6;
const FEE_TOLERANCE = 1; // dollars

const finite = (x) => (Number.isFinite(x) ? x : null);

/**
 * Fill a term sheet's labels, and NOTHING else.
 *
 * The rate and the amortisation term are left exactly as given, including
 * absent. `runModel` defaults them to 6.5% and 25 years, which is right for a
 * deal being sketched and wrong for a quote: a term sheet with no rate would
 * be priced at the house default and sit in the comparison looking like a
 * lender's offer. `priceTermSheet` refuses those instead — see UNPRICEABLE.
 */
export function resolveTermSheet(sheet = {}) {
  const key = sheet.key ?? sheet.lender ?? 'option';
  return {
    ...sheet,
    key,
    lender: sheet.lender ?? key,
    product: sheet.product ?? null,
    rateType: sheet.rateType ?? RATE_TYPE.FIXED,
    originationFeePct: Number.isFinite(sheet.originationFeePct) ? sheet.originationFeePct : 0,
    limits: {
      maxLTC: sheet.maxLTC ?? DEFAULT_DEBT_SIZING.maxLTC,
      minDSCR: sheet.minDSCR ?? DEFAULT_DEBT_SIZING.minDSCR,
      minDebtYield: sheet.minDebtYield ?? DEFAULT_DEBT_SIZING.minDebtYield,
    },
  };
}

/**
 * The deal as this lender would underwrite it.
 *
 * `interestOnlyMonths` is passed through `assumptions` rather than set on the
 * deal, because that is the key the engine reads; and it is passed ONLY when
 * the sheet states one, so that a sheet which is silent inherits the model's
 * own rule (interest-only through stabilisation) instead of being pinned to a
 * zero this module invented.
 */
function dealForSheet(deal, sheet, financingCosts) {
  const assumptions = { ...(deal.assumptions || {}) };
  if (sheet.interestOnlyMonths !== undefined) {
    assumptions.interestOnlyMonths = sheet.interestOnlyMonths;
  }
  return {
    ...deal,
    sizeDebtToConstraints: true,
    interestRate: sheet.interestRate,
    loanTerm: sheet.loanTerm,
    debtSizing: sheet.limits,
    assumptions,
    financingCosts: (deal.financingCosts ?? 0) + financingCosts,
  };
}

/**
 * Price one term sheet against one deal.
 *
 * The origination fee is a fixed point of its own: the fee is a share of the
 * loan, the fee is spent at closing so it enters the basis, and the basis is
 * what the loan-to-cost test is measured against. It is solved the same way the
 * engine solves the interest reserve — a few passes, and the residual reported
 * rather than assumed away. A fee of zero settles on the first pass.
 */
export function priceTermSheet(deal = {}, rawSheet = {}, { asOf } = {}) {
  const sheet = resolveTermSheet(rawSheet);
  const identity = {
    key: sheet.key,
    lender: sheet.lender,
    product: sheet.product,
    rateType: sheet.rateType,
    interestRate: finite(sheet.interestRate),
    loanTerm: finite(sheet.loanTerm),
    interestOnlyMonths: sheet.interestOnlyMonths ?? null,
    originationFeePct: sheet.originationFeePct,
    limits: sheet.limits,
  };

  /**
   * A quote with no rate or no term is not a cheap quote, it is not a quote.
   * Returned as unpriceable rather than sized against the engine's defaults,
   * which would put a house assumption in the comparison under a lender's name.
   */
  const unpriceable = [];
  if (!Number.isFinite(sheet.interestRate)) unpriceable.push(UNPRICEABLE.NO_RATE);
  if (!(sheet.loanTerm > 0)) unpriceable.push(UNPRICEABLE.NO_TERM);
  if (unpriceable.length) {
    return { ...identity, priced: false, unpriceable, notModelled: [], model: null };
  }

  let fee = 0;
  let model = null;
  let feeSettled = false;
  let passes = 0;
  while (passes < FEE_MAX_PASSES) {
    passes++;
    model = runModel(dealForSheet(deal, sheet, fee), {});
    const loan = model.financing?.permanentLoanBalance;
    const nextFee = Number.isFinite(loan) ? Math.max(0, loan) * (sheet.originationFeePct / 100) : 0;
    feeSettled = Math.abs(nextFee - fee) < FEE_TOLERANCE;
    fee = nextFee;
    if (feeSettled) break;
  }

  // A deal nobody finished entering is not this module's problem to solve, and
  // it is not a term sheet problem either. Carried through so the caller can
  // tell "this lender will not lend" from "we never gave it the revenue".
  if (model.incomplete) {
    return {
      ...identity,
      priced: false,
      unpriceable: [],
      incomplete: true,
      unmeasured: model.unmeasured ?? [],
      notModelled: [],
      model,
    };
  }

  const sizing = model.financing.sizing ?? {};
  const notModelled = [];
  if (sheet.rateType === RATE_TYPE.FLOATING) notModelled.push(NOT_MODELLED.FLOATING_RATE);
  if (!feeSettled) notModelled.push(NOT_MODELLED.FEE_UNSETTLED);
  if (sizing.converged === false) notModelled.push(NOT_MODELLED.SIZING_UNCONVERGED);

  return {
    ...identity,
    priced: true,
    unpriceable: [],
    incomplete: false,
    unmeasured: [],
    asOf: asOf ?? null,

    /** What the lender funds, and which of its three tests decided. */
    loanAmount: finite(sizing.loanAmount),
    bindingConstraint: sizing.bindingConstraint ?? null,
    constraints: sizing.constraints ?? null,
    commitment: finite(model.financing.loanCommitment),
    permanentBalance: finite(model.financing.permanentLoanBalance),
    ltc: finite(model.financing.ltc),

    /** What it costs the sponsor. */
    equityRequired: finite(model.financing.equityCommitment),
    peakEquity: finite(model.returns.peakEquity),
    originationFee: fee,
    /** Passes the fee fixed point took; 1 means it settled at once (a fee of zero). */
    feePasses: passes,

    /** What it does to the return and to the cushion. */
    leveredIRR: finite(model.returns.leveredIRR),
    equityMultiple: finite(model.returns.equityMultiple),
    stabilizedDSCR: finite(model.operating.stabilizedDSCR),
    minDSCR: finite(model.operating.minDSCR),
    debtYield: finite(model.operating.debtYield),
    annualDebtService: finite(model.financing.annualDebtService),

    /** Reported, never hidden: these qualify every figure above. */
    notModelled,
    sizing: {
      honoured: sizing.honoured ?? null,
      converged: sizing.converged ?? null,
      passes: sizing.passes ?? null,
    },
    model,
  };
}

/** Higher is better on these; lower is better on `equity`. */
const AXIS_READS = {
  proceeds: { field: 'loanAmount', better: 'high' },
  equity: { field: 'equityRequired', better: 'low' },
  leveredIRR: { field: 'leveredIRR', better: 'high' },
  dscr: { field: 'minDSCR', better: 'high' },
};

/**
 * Which option leads on one axis, or null when nothing can be read.
 *
 * Ties return the FIRST option in the order given, and `tied` names every
 * option that shares the lead, so a caller never presents a coin-toss as a
 * finding.
 */
function leaderOn(options, axis) {
  const { field, better } = AXIS_READS[axis];
  const readable = options.filter((o) => o.priced && Number.isFinite(o[field]));
  if (!readable.length) return null;
  let best = readable[0];
  for (const o of readable.slice(1)) {
    const wins = better === 'high' ? o[field] > best[field] : o[field] < best[field];
    if (wins) best = o;
  }
  const tied = readable.filter((o) => o[field] === best[field]).map((o) => o.key);
  return { axis, key: best.key, value: best[field], tied };
}

/**
 * Compare term sheets against one deal.
 *
 * THERE IS NO WINNER FIELD, AND THAT IS THE POINT.
 *
 * The obvious thing to return is a ranking, and the obvious ranking is by
 * proceeds, because proceeds is the number a borrower asks for first. It is
 * also the worst available answer: the loan that lends most is the loan with
 * the thinnest coverage, the shortest fuse at maturity and usually the highest
 * rate. Ranking on it would turn a tool that shows a tradeoff into a tool that
 * resolves it in the direction of more leverage, every time, silently.
 *
 * So each axis gets a leader, and when the leaders disagree the disagreement is
 * the finding. `agreement` is true only when one option leads on everything —
 * which does happen, and is then worth saying plainly.
 *
 * @param {Object} deal
 * @param {Array}  termSheets
 * @returns {{options:Array, leaders:Object, agreement:boolean, comparable:boolean, ...}}
 */
export function compareDebtOptions(deal = {}, termSheets = [], { asOf } = {}) {
  const options = termSheets.map((s) => priceTermSheet(deal, s, { asOf }));
  const priced = options.filter((o) => o.priced);

  const leaders = {};
  for (const axis of AXES) leaders[axis] = leaderOn(options, axis);

  const led = AXES.map((a) => leaders[a]?.key).filter(Boolean);
  const agreement = led.length > 0 && new Set(led).size === 1;

  /**
   * When every lender is stopped by the same test, the limit is the DEAL.
   *
   * Three sheets all binding on coverage is not three similar offers; it is the
   * asset telling you it does not throw off enough NOI to carry more debt at
   * any of these rates. More equity does not fix a coverage-bound deal, so a
   * borrower reading only the proceeds column would make the wrong phone call —
   * shopping for a fourth lender instead of re-cutting the deal.
   */
  const bindings = new Set(priced.map((o) => o.bindingConstraint).filter(Boolean));
  const sharedBindingConstraint = priced.length > 1 && bindings.size === 1
    ? [...bindings][0]
    : null;

  /**
   * Whether the priced figures sit on the same footing.
   *
   * A floating quote priced at today's index and a fixed quote priced for ten
   * years are not two points on one scale, and an unconverged solve is not a
   * solved number. Both still appear in `options` — withholding a lender's
   * terms because we cannot model them is its own kind of lie — but the
   * comparison says it is not apples to apples.
   */
  const incomparable = [...new Set(priced.flatMap((o) => o.notModelled))];

  return {
    options,
    pricedCount: priced.length,
    unpriceableCount: options.filter((o) => !o.priced && o.unpriceable.length).length,
    incompleteCount: options.filter((o) => o.incomplete).length,
    leaders,
    agreement,
    sharedBindingConstraint,
    comparable: priced.length > 1 && incomparable.length === 0,
    incomparable,
    /** True when there is nothing to compare: one option is not a comparison. */
    trivial: priced.length <= 1,
  };
}

/**
 * One line per option, for a surface that has no room for the table.
 *
 * Deliberately leads with the binding constraint rather than the loan amount,
 * because the constraint is the actionable half: an LTC-bound deal is solved
 * with equity and a coverage-bound deal is not solved with equity at all.
 */
export function describeOption(option) {
  if (!option.priced) {
    if (option.incomplete) return `${option.lender}: not priced — deal incomplete`;
    return `${option.lender}: not priced — ${option.unpriceable.join(', ')}`;
  }
  const bound = option.bindingConstraint
    ? `${CONSTRAINT_LABEL[option.bindingConstraint]}-bound`
    : 'no test binds';
  const qualified = option.notModelled.length ? ` (${option.notModelled.join(', ')})` : '';
  return `${option.lender}: ${bound}${qualified}`;
}
