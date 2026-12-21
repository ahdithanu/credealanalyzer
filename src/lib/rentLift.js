/**
 * What a rent increase is worth, and what it is worth after expenses.
 *
 * The seminar formula (#8 in the distillation) capitalises the rent increase:
 *
 *     value = units x monthly increase x occupancy x 12 / cap rate
 *     350 units x $400 x 93% x 12 / 0.05 = $31.2M
 *
 * That is the number everyone quotes, and this module computes it faithfully,
 * because a figure you cannot reproduce is a figure you cannot argue with.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * IT OVERSTATES THE VALUE, AND BY A KNOWABLE AMOUNT.
 *
 * It capitalises gross RENT. Value is NOI divided by a cap rate, and NOI is
 * net of operating expense. Whether the gap matters depends on how expenses
 * behave when rent rises, and in this engine that question has a settled
 * answer: `finance.js` models operating expense as a share of gross revenue
 * (`grossRevenue x operatingExpenseRatio`), so a dollar of new rent brings
 * `ratio` cents of new expense with it. The NOI gain is the rent gain times
 * (1 - ratio).
 *
 * At the multifamily house default of 32% that is a third of the headline
 * figure. On the Pompano deal's 18.4% it is nearly a fifth. Either way it is
 * not a rounding difference, and reporting only the headline would put a
 * number in an IC memo that the model behind it does not support.
 *
 * So both are returned, named for what they are. Property tax and reserves are
 * deliberately NOT netted: tax follows the assessed basis rather than the rent
 * roll, and reserves are per unit — neither moves because a lease renews
 * higher.
 * ─────────────────────────────────────────────────────────────────────────────
 */

const finite = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
};

/**
 * @param {Object} opts
 * @param {number} opts.units
 * @param {number} [opts.monthlyRentIncrease]  stated directly, per unit
 * @param {number} [opts.inPlaceRent]          per unit, per month
 * @param {number} [opts.marketRent]           per unit, per month
 * @param {number} [opts.occupancy]            0-1; the share of units that will pay it
 * @param {number} opts.capRate                PERCENT, as deal records carry it (5.6)
 * @param {number} [opts.operatingExpenseRatio] PERCENT; omit to skip the net figure
 */
export function rentLift({
  units,
  monthlyRentIncrease = null,
  inPlaceRent = null,
  marketRent = null,
  occupancy = 1,
  capRate,
  operatingExpenseRatio = null,
} = {}) {
  const blank = {
    monthlyLiftPerUnit: null,
    annualGrossGain: null,
    grossValueCreated: null,
    annualNetGain: null,
    netValueCreated: null,
    overstatementPct: null,
    hasUpside: null,
    reasons: [],
  };

  const u = finite(units);
  // PERCENT in, decimal used. The engine's `amortizingPayment` takes a decimal
  // and this module's inputs are percent like every other rate on a deal
  // record, so the conversion is named here rather than left to a caller.
  const capPct = finite(capRate);
  const cap = capPct === null ? null : capPct / 100;
  const occ = finite(occupancy);

  // A lift stated outright wins over one derived from two rents: if somebody
  // has done the rent study, that is the better number.
  let lift = finite(monthlyRentIncrease);
  const inPlace = finite(inPlaceRent);
  const market = finite(marketRent);
  if (lift === null && inPlace !== null && market !== null) lift = market - inPlace;

  if (u === null || !(u > 0)) return { ...blank, reasons: ['No unit count'] };
  if (lift === null) return { ...blank, reasons: ['No rent increase, and no in-place and market pair to derive one from'] };

  // In-place at or above market is the §3.4 review flag: there is no lift to
  // capitalise, and a negative one is not a write-down — it means the rent
  // roll is already ahead of the market and will not renew at today's rents.
  if (lift <= 0) {
    return {
      ...blank,
      monthlyLiftPerUnit: lift,
      hasUpside: false,
      reasons: [lift === 0
        ? 'In-place rent is at market: no rent-lift upside'
        : `In-place rent is $${Math.abs(lift).toFixed(0)} above market: no lift, and renewal risk`],
    };
  }

  if (cap === null || !(cap > 0)) {
    return {
      ...blank,
      monthlyLiftPerUnit: lift,
      hasUpside: true,
      reasons: ['No cap rate: the income gain is known but cannot be capitalised'],
    };
  }

  // Occupancy is what separates a realised gain from a potential one — the
  // difference between formula #8, which carries it, and #9 and #10, which do
  // not and are therefore quoting the figure at full occupancy. Defaulting to
  // 1 reproduces those two exactly.
  const realisedOcc = occ === null ? 1 : Math.min(1, Math.max(0, occ));
  const annualGrossGain = u * lift * 12 * realisedOcc;
  const grossValueCreated = annualGrossGain / cap;

  const ratio = finite(operatingExpenseRatio);
  let annualNetGain = null;
  let netValueCreated = null;
  let overstatementPct = null;
  const reasons = [];

  if (ratio !== null && ratio >= 0 && ratio < 100) {
    annualNetGain = annualGrossGain * (1 - ratio / 100);
    netValueCreated = annualNetGain / cap;
    overstatementPct = grossValueCreated > 0
      ? ((grossValueCreated - netValueCreated) / grossValueCreated) * 100
      : null;
    reasons.push(
      `Capitalising gross rent overstates the value created by ${ratio}% — the operating `
      + 'expense ratio — because this engine models expense as a share of gross revenue',
    );
  } else {
    reasons.push('No operating expense ratio: only the gross figure is available, and it is an upper bound');
  }

  if (realisedOcc < 1) {
    reasons.push(`Struck at ${(realisedOcc * 100).toFixed(0)}% occupancy: vacant units pay no increase`);
  }

  return {
    monthlyLiftPerUnit: lift,
    annualGrossGain,
    grossValueCreated,
    annualNetGain,
    netValueCreated,
    overstatementPct,
    hasUpside: true,
    reasons,
  };
}
