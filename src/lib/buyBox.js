/**
 * The buy box — a written list of criteria turned into something the tool
 * enforces.
 *
 * A buy box that lives in a document is a buy box you argue yourself out of at
 * 11pm on a deal you like. This module holds the criteria as data, tests a
 * candidate against every one of them, and returns a per-criterion verdict with
 * the measured value beside the threshold. The point is not the pass/fail; it
 * is that the failure says WHICH rule and BY HOW MUCH, so the decision to
 * override is made explicitly and once.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * THREE VERDICTS, NOT TWO
 *
 *   'pass'     measured, inside the criterion
 *   'fail'     measured, outside it
 *   'unknown'  not measured — the candidate does not carry the input
 *
 * The third is the one that matters and the one a boolean filter destroys. A
 * centre whose rent roll nobody has keyed in has not passed the tenant
 * concentration test; it has not taken it. Scoring that as a pass fills a
 * shortlist with deals whose worst feature is the one nobody looked at, and
 * scoring it as a fail throws away every deal at the top of the funnel, which
 * is all of them. So `unknown` is reported as itself, it is counted separately,
 * and `verdict` is never 'pass' while anything material is unknown.
 *
 * `severity` separates the criteria that end a conversation from the ones that
 * start a negotiation. Price is a 'hard' rule: outside the range, it is not
 * your deal. Tenant mix is 'soft': a centre at 28% restaurants is a different
 * object from one at 60%, and collapsing both to 'fail' loses that.
 * ─────────────────────────────────────────────────────────────────────────────
 */

// Explicit extension, unlike the rest of src/lib, so this module and its
// dependency can be imported by plain Node as well as by Vite — which is what
// lets scripts/buybox.mjs screen a broker's list without a build step. Vite
// resolves an explicit extension identically.
import { analyseRentRoll } from './rentRoll.js';
// No dependencies of its own, so the plain-Node path this module protects
// stays intact.
import { unmeasuredInputs } from './materialInputs.js';

/** Finite number, or null. */
function finite(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

const pct = (n) => (n === null ? null : `${n.toFixed(1)}%`);
const money = (n) => (n === null ? null : `$${Math.round(n).toLocaleString()}`);
const psf = (n) => (n === null ? null : `$${n.toFixed(2)}/SF`);
const yrs = (n) => (n === null ? null : `${n.toFixed(1)} yr`);

/**
 * A criterion.
 *
 * `measure` returns the number (or null when unmeasurable); `test` decides.
 * They are separate so the report can show the measured value on a failure,
 * which is the only part anyone reads.
 */
function range(key, label, {
  min = null, max = null, exclusiveMax = null, severity = 'hard', format = String, note,
}) {
  return {
    key,
    label,
    severity,
    note,
    threshold: [
      min === null ? null : `at least ${format(min)}`,
      max === null ? null : `at most ${format(max)}`,
      // `below`, not `at most`. The distinction is the whole of rule 5: paying
      // EXACTLY replacement cost is not buying below replacement cost, and an
      // inclusive bound would pass it.
      exclusiveMax === null ? null : `below ${format(exclusiveMax)}`,
    ].filter(Boolean).join(', '),
    test(value) {
      if (value === null) return 'unknown';
      if (min !== null && value < min) return 'fail';
      if (max !== null && value > max) return 'fail';
      if (exclusiveMax !== null && value >= exclusiveMax) return 'fail';
      return 'pass';
    },
    format,
  };
}

/**
 * The small-bay neighbourhood strip centre box.
 *
 * Every threshold here is the operator's, not a house view. They are collected
 * in one place so changing one is a deliberate edit rather than a number
 * adjusted inside a condition.
 */
export const STRIP_CENTER_BOX = {
  key: 'strip-center',
  name: 'Small-bay neighbourhood strip centre',
  propertyType: 'retail',
  criteria: [
    range('buildingSize', 'Building size', {
      min: 8000, max: 25000, format: (n) => `${n.toLocaleString()} SF`,
    }),
    range('bayCount', 'Bay count', {
      min: 5, max: 12, format: (n) => `${n} bays`,
      note: 'Enough tenants that one vacancy does not break the deal; small enough that '
        + 'institutions ignore it.',
    }),
    range('avgBaySF', 'Average bay size', {
      min: 1200, max: 2500, severity: 'soft', format: (n) => `${n.toLocaleString()} SF`,
    }),
    range('price', 'Purchase price', {
      min: 1_500_000, max: 4_000_000, format: money,
    }),
    range('pricePSF', 'Price per SF', {
      // `psf`, not a raw interpolation: a computed price per SF is a ratio and
      // carries the whole float. $5.2M over 18,000 SF printed as
      // "$288.8888888888889/SF" beside a threshold of "$200/SF".
      min: 100, max: 200, format: psf,
      note: 'Checked independently of total price: the two ranges do not line up at the '
        + 'corners. 25,000 SF at $200/SF is $5M, past the price cap; 8,000 SF at $100/SF '
        + 'is $800k, under the floor.',
    }),
    range('yearBuilt', 'Vintage', {
      min: 1985, format: (n) => String(n),
      note: 'Roof, HVAC and parking lot are the capex landmines. Get remaining useful '
        + 'life on all three before the LOI, not after.',
    }),
    range('occupancyPct', 'Occupancy', {
      min: 80, max: 100, format: pct,
      note: 'One or two vacant bays is the value-add. Note this interacts with bay count: '
        + 'at 5 bays, two vacant is 40% and breaks this floor.',
    }),
    range('largestTenantShare', 'Largest tenant share of rent', {
      max: 30, format: pct,
      note: 'The retail version of "do not buy a 4-unit". Grouped by operator, so three '
        + 'bays held by one tenant count once.',
    }),
    range('restaurantSharePct', 'Restaurant share of rent', {
      max: 25, severity: 'soft', format: pct,
      note: 'Turnover, grease traps, and a buildout the landlord eats on exit.',
    }),
    range('waltYears', 'Weighted average lease term', {
      min: 3, format: yrs,
      note: 'Weighted by rent, not area.',
    }),
    range('rentVsMarketPct', 'In-place rent vs market', {
      max: 0, severity: 'soft', format: (n) => `${n > 0 ? '+' : ''}${n.toFixed(1)}%`,
      note: 'At or below market. Above-market rent looks like income in the OM and '
        + 'resets down at renewal.',
    }),
    range('trafficCount', 'Traffic count', {
      min: 15000, format: (n) => `${n.toLocaleString()} VPD`,
    }),
    range('parkingPer1000SF', 'Parking ratio', {
      min: 4, format: (n) => `${n.toFixed(1)} per 1,000 SF`,
    }),
    range('popGrowth3mi', '3-mile population growth', {
      min: 0, severity: 'soft', format: (n) => `${n > 0 ? '+' : ''}${n.toFixed(1)}%`,
      note: 'Growing or at least stable. Negative is the one to walk from.',
    }),
  ],
};

/**
 * The small multifamily box.
 *
 * Kept deliberately short. It is a different asset class with different
 * diligence, and padding it with retail-shaped criteria would imply this tool
 * checks things for multifamily that it does not.
 */
export const SMALL_MULTIFAMILY_BOX = {
  key: 'small-multifamily',
  name: 'Small multifamily',
  propertyType: 'multifamily',
  criteria: [
    range('units', 'Unit count', { min: 16, max: 32, format: (n) => `${n} units` }),
    range('price', 'Purchase price', { min: 1_000_000, max: 3_000_000, format: money }),
    range('pricePerUnit', 'Price per unit', {
      min: null, max: null, severity: 'soft', format: money,
      note: 'Reported, not gated: the unit and price ranges already imply $31k–$188k per '
        + 'door, and a second threshold on the same two numbers would not add a test.',
    }),
    range('yearBuilt', 'Vintage', { min: 1980, format: (n) => String(n) }),
    reported('sellerUrgency', 'Seller urgency', {
      format: (v) => ({
        high: 'High — maturing, floating, or cannot refinance',
        watch: 'Watch — refinancing is a live question',
        none: 'None — this seller has no reason to move',
        unknown: 'Not assessed',
      }[v] ?? String(v)),
      note: 'Reported, not gated: a fact about the seller, not about whether the asset '
        + 'fits. See src/lib/existingDebt.js.',
    }),
    range('occupancyPct', 'Occupancy', { min: 80, max: 100, severity: 'soft', format: pct }),
    range('pricePerUnitVsReplacementPct', 'Price vs replacement cost', {
      exclusiveMax: 100, format: pct,
      note: 'Rule 5: buy below replacement cost. HARD, because paying more per door than it '
        + 'costs to build one is a bet on the market rather than on the asset — and the '
        + 'builder competing with you has no such problem. Needs a replacement cost per '
        + 'unit keyed on the deal; without one this reads unmeasured, not passed.',
    }),
    range('rentToPricePct', 'Rent to price (1% rule)', {
      min: 1, severity: 'soft', format: (n) => `${n.toFixed(2)}%`,
      note: 'Rule 2: at $100,000 a door the rent should be about $1,000 a month. SOFT — it is '
        + 'a sanity check on price, not a test an asset passes or fails, and it reads low in '
        + 'every market where appreciation is doing the work. Measured on in-place revenue '
        + 'where one is keyed; gross potential flatters it by exactly the vacancy.',
    }),
  ],
};

export const BUY_BOXES = {
  [STRIP_CENTER_BOX.key]: STRIP_CENTER_BOX,
  [SMALL_MULTIFAMILY_BOX.key]: SMALL_MULTIFAMILY_BOX,
};

/**
 * A criterion that is REPORTED, never graded.
 *
 * `evaluate` treats an empty threshold as reported, so this is the categorical
 * sibling of a `range` with no bounds. It exists for facts that belong beside
 * the verdict without being part of it.
 *
 * Seller urgency is the case it was added for. The buy box asks whether the
 * ASSET fits the criteria; whether the seller has a reason to transact is a
 * fact about the counterparty. Gating on it would mean every deal whose loan
 * nobody has looked up — which is all of them today — stops reading as a fit,
 * and "this asset is wrong for us" and "we have not researched the seller" are
 * different answers that a single verdict cannot carry.
 *
 * To make it gating instead, give it a threshold and a test. That is a
 * deliberate decision about what the verdict means, not a tweak.
 */
function reported(key, label, { severity = 'soft', format = String, note } = {}) {
  return { key, label, severity, note, threshold: '', test: () => 'reported', format };
}

/**
 * Pull every measurable figure out of a deal, deriving what can be derived.
 *
 * Kept separate from the testing so the measurement is inspectable: a caller
 * that disagrees with a verdict can see the number it was reached from.
 */
export function measure(deal = {}, { asOf, debt } = {}) {
  const roll = Array.isArray(deal.rentRoll) && deal.rentRoll.length
    ? analyseRentRoll(deal.rentRoll, { asOf })
    : null;

  // The rent roll wins where it disagrees with the header figures. A keyed roll
  // is the primary document; `buildingSize` on the deal record is somebody's
  // summary of it, and when they differ the summary is the one that is wrong.
  const buildingSize = roll?.totalSF ?? finite(deal.buildingSize);
  const price = finite(deal.purchasePrice);
  const units = finite(deal.units);

  return {
    buildingSize,
    bayCount: roll?.bayCount ?? finite(deal.bayCount),
    avgBaySF: roll?.bayCount ? (roll.totalSF === null ? null : roll.totalSF / roll.bayCount) : null,
    price,
    pricePSF: price !== null && buildingSize ? price / buildingSize : null,
    pricePerUnit: price !== null && units ? price / units : null,
    units,
    yearBuilt: finite(deal.yearBuilt),
    occupancyPct: roll?.occupancyPct
      ?? (finite(deal.vacancyRate) === null ? null : 100 - finite(deal.vacancyRate)),
    // The seller's loan, as assessed by src/lib/existingDebt.js.
    //
    // Passed in rather than computed here. This module imports only
    // rentRoll.js so that scripts/buybox.mjs can screen a broker's list in
    // plain Node with no build step; assessExistingDebt reaches the pro-forma
    // engine for its payment function, and pulling that whole chain into the
    // screening tier to derive one label would cost the thing that makes this
    // tier useful.
    //
    // A deal carrying raw `existingDebt` with no assessment therefore reads
    // `null` — unknown — which is honest in both directions: nobody looked up
    // the loan, or nobody ran the assessment. Either way it has not been
    // measured, and a test pins that it degrades this way rather than
    // silently reporting a comfortable seller.
    sellerUrgency: (deal.debtAssessment ?? debt)?.urgency ?? null,
    monthsToMaturity: (deal.debtAssessment ?? debt)?.monthsToMaturity ?? null,
    /**
     * PRICE AS A PERCENTAGE OF REPLACEMENT COST, per unit.
     *
     * Rule 5: buy below replacement cost. Expressed as a ratio rather than a
     * dollar gap so one threshold covers every market — $448k a door against
     * $600k to rebuild is the same finding as $90k against $120k.
     *
     * Null where either side is unmeasured, which is the common case: a
     * replacement cost per unit is a number somebody has to go and get, and a
     * rule nobody has the input for reads as unmeasured rather than as passed.
     */
    pricePerUnitVsReplacementPct: (() => {
      const replacement = finite(deal.replacementCostPerUnit);
      const perUnit = price !== null && units ? price / units : null;
      if (replacement === null || replacement <= 0 || perUnit === null) return null;
      return (perUnit / replacement) * 100;
    })(),

    /**
     * THE 1% RULE: monthly rent per unit against price per unit.
     *
     * At $100,000 a door the rent should be about $1,000 a month. Measured off
     * the IN-PLACE revenue where one is keyed, because the rule is about rent
     * being collected rather than rent the schedule hopes for; gross potential
     * is the fallback and flatters the ratio by exactly the vacancy.
     *
     * Rent only. `otherIncome` is a separate field precisely so that laundry
     * and parking cannot be counted as rent in this test.
     */
    rentToPricePct: (() => {
      const perUnit = price !== null && units ? price / units : null;
      const annualRent = finite(deal.assumptions?.inPlaceRevenue) ?? finite(deal.grossRevenue);
      if (perUnit === null || perUnit <= 0 || annualRent === null || !units) return null;
      return ((annualRent / units / 12) / perUnit) * 100;
    })(),

    largestTenantShare: roll?.largestTenantShare ?? null,
    restaurantSharePct: roll?.restaurantSharePct ?? null,
    waltYears: roll?.waltYears ?? null,
    rentVsMarketPct: roll?.rentVsMarketPct ?? null,
    trafficCount: finite(deal.trafficCount),
    parkingPer1000SF: finite(deal.parkingSpaces) !== null && buildingSize
      ? (finite(deal.parkingSpaces) / buildingSize) * 1000
      : null,
    popGrowth3mi: finite(deal.popGrowth3mi),
    // Carried through for the report, not tested: they are context a reader
    // wants next to the verdict.
    anchorStatus: deal.anchorStatus ?? null,
    inPlaceRentPSF: roll?.inPlaceRentPSF ?? null,
    nnnShareOfRentPct: roll?.nnnShareOfRentPct ?? null,
    rolloverByYear: roll?.rolloverByYear ?? null,
    amazonResistantSharePct: roll?.amazonResistantSharePct ?? null,
  };
}

/**
 * Test a deal against a buy box.
 *
 * @returns {{
 *   box: string, verdict: 'pass'|'review'|'fail'|'incomplete',
 *   results: Array, passed: number, failed: number, unknown: number,
 *   hardFailures: Array, measured: object
 * }}
 */
export function evaluate(deal, boxKey = STRIP_CENTER_BOX.key, { asOf, debt } = {}) {
  const box = BUY_BOXES[boxKey];
  if (!box) throw new Error(`unknown buy box: ${boxKey}`);

  // `debt` is FORWARDED. It was destructured in measure() and documented as the
  // injection point for a seller-position assessment, and evaluate() dropped
  // it — so the only way an assessment ever reached a criterion was
  // `deal.debtAssessment`, and every caller that passed `debt` to evaluate was
  // silently ignored. measure()'s own tests passed because they call measure
  // directly.
  const measured = measure(deal, { asOf, debt });

  const results = box.criteria.map((c) => {
    const value = measured[c.key] ?? null;
    // A criterion with no bounds is reported, never tested — see the note on
    // pricePerUnit. Testing it would always pass and pad the score.
    const status = c.threshold === '' ? 'reported' : c.test(value);
    return {
      key: c.key,
      label: c.label,
      severity: c.severity,
      status,
      value,
      display: value === null ? null : c.format(value),
      threshold: c.threshold,
      note: c.note,
    };
  });

  /**
   * Material inputs nobody supplied — judged on the RAW record, and judged
   * strictly: at this layer a zero typed into a revenue field is data entry,
   * not an instruction.
   *
   * These are not criteria and are not graded. A criterion asks whether a
   * measured value sits inside a range; this asks whether there is a
   * measurement at all, which is a question about the deal rather than about
   * the box, and the same answer on every box.
   */
  const unmeasured = unmeasuredInputs(deal);

  const graded = results.filter((r) => r.status !== 'reported');
  const passed = graded.filter((r) => r.status === 'pass').length;
  const failed = graded.filter((r) => r.status === 'fail').length;
  const unknown = graded.filter((r) => r.status === 'unknown').length;
  const hardFailures = graded.filter((r) => r.status === 'fail' && r.severity === 'hard');

  /**
   * The verdict, in the order the cases actually matter.
   *
   * Incompleteness outranks a pass, because a deal cannot pass a test it has
   * not taken — this is the whole reason 'unknown' exists as a third state.
   * What outranks a HARD FAILURE is the subject of the next paragraph, and it
   * is not what this module originally argued.
   */
  /**
   * AN UNMEASURED CRITERION NOW OUTRANKS A HARD FAILURE, and that is a
   * reversal of what this module used to argue.
   *
   * The old rule put hard failures first, on the reasoning that a centre
   * outside the price range does not become interesting because the rent roll
   * is immaculate. That holds for criteria the box can test. It does not hold
   * for a deal nobody finished entering: a seven-deal walkthrough produced
   * four revenue-less deals of which two graded "Incomplete" and two graded
   * "Outside", and the difference was which unrelated criterion happened to
   * breach. Both deals were in the same state — unmeasured — and the verdict
   * said otherwise.
   *
   * So a deal with anything still unmeasured reads as unmeasured. The hard
   * failures are NOT swallowed: they stay on `hardFailures`, beside
   * `unmeasured`, because "this is outside the box" and "we have not finished
   * measuring it" are both true and a reader needs both. What they no longer
   * do is arrive as the same word.
   *
   * `unmeasured` carries material inputs that are absent from the deal record
   * entirely — revenue, today. It is REPORTED, not gated, because the buy box
   * tests none of its criteria against revenue: a strip centre is judged on
   * size, price, concentration and WALT, and grading it incomplete for a field
   * it never consults would be a verdict about the wrong thing. The engine is
   * where a missing revenue withholds returns, which is the layer that
   * actually divides by it.
   */
  let verdict;
  if (unknown > 0) verdict = 'incomplete';
  else if (hardFailures.length) verdict = 'fail';
  else if (failed > 0) verdict = 'review';
  else verdict = 'pass';

  return {
    box: box.key,
    boxName: box.name,
    verdict,
    passed,
    failed,
    unknown,
    hardFailures,
    /** Material inputs with no measurement. Reported beside hardFailures, never instead of them. */
    unmeasured,
    results,
    measured,
    /** What to key in next, highest-leverage first: the hard rules nobody measured. */
    missing: graded
      .filter((r) => r.status === 'unknown')
      .sort((a, b) => (a.severity === 'hard' ? -1 : 1) - (b.severity === 'hard' ? -1 : 1))
      .map((r) => r.key),
  };
}

/**
 * Rank a list of deals against a box.
 *
 * Sorted by verdict first and then by how many criteria a deal actually clears,
 * so an incomplete deal that passes eight tests outranks an incomplete deal
 * that passes two — the shortlist orders by what is known, and the `missing`
 * list on each row says what to go and find out.
 */
export function rank(deals = [], boxKey = STRIP_CENTER_BOX.key, opts = {}) {
  const ORDER = { pass: 0, review: 1, incomplete: 2, fail: 3 };
  return deals
    .map((d) => ({ deal: d, ...evaluate(d, boxKey, opts) }))
    .sort((a, b) => (ORDER[a.verdict] - ORDER[b.verdict])
      || (b.passed - a.passed)
      || (a.failed - b.failed));
}
