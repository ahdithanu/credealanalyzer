import React, { useEffect, useMemo, useRef, useState } from 'react';
import { runModel, DEFAULT_DEBT_SIZING } from '../lib/finance';
import { validate, flagCounts, breakEvenBreach, DEFAULT_COVENANTS } from '../lib/validation';
import { overrides, firmDefault, FIRM_DEFAULTS } from '../lib/firmDefaults';
import { propertyTypes, constructionTypes } from '../lib/propertyTypes';
import { Panel, MetricStrip, FlagList, Seg } from '../ui/components';
import { irrQualification, irrMarkText, IRR_FOOTNOTE, IRR_SHORT } from './irrQualification';
import { money, money0, thousands, pct, mult, bps, num, NA } from '../lib/format';
import { serializeDealFile, dealFileName } from '../lib/dealFile';
import { assessExistingDebt, URGENCY } from '../lib/existingDebt';
import { rentLift } from '../lib/rentLift';
import { downloadText } from '../lib/fileIo';
import { api, isMultiTenant } from '../lib/api';

const GROUPS = [
  { key: 'site',      label: 'Site & program' },
  { key: 'budget',    label: 'Dev budget' },
  { key: 'revenue',   label: 'Revenue' },
  { key: 'opex',      label: 'OpEx' },
  { key: 'financing', label: 'Financing' },
  { key: 'exit',      label: 'Exit' },
  // The seller's loan and my rent study. Not underwriting inputs — neither
  // changes a return — but the two questions that decide whether a deal is
  // worth a phone call: why would they sell, and what is the upside worth.
  { key: 'seller',    label: 'Seller & upside' },
  // P7. Every assumption on one page, with where each value came from. The six
  // tabs above are where you CHANGE a figure; this is where you check what the
  // model is actually running, which previously meant opening all six and
  // holding them in your head.
  { key: 'all',       label: 'All assumptions' },
];

const FIELDS = {
  site: [
    // P3. The field was always persisted by dealStore and never had a box, so a
    // pipeline of seven prospects read as seven rows called "Untitled deal".
    { f: 'name', label: 'Deal name', type: 'text' },
    { f: 'location', label: 'Market', type: 'text' },
    { f: 'propertyType', label: 'Property type', type: 'select', options: propertyTypes },
    { f: 'constructionType', label: 'Construction', type: 'select', options: constructionTypes },
    { f: 'buildingSize', label: 'Building size', unit: 'sf' },
    { f: 'units', label: 'Units', unit: '' },
    // Rule 5's other half. Without it the box reports the rule as unmeasured
    // rather than passed, which is why this belongs on the form and not in a
    // firm default: what it costs to build a door is a market fact somebody
    // has to go and get.
    { f: 'replacementCostPerUnit', label: 'Replacement cost / unit', unit: '$', placeholder: 'rule 5 unmeasured without it' },
  ],
  budget: [
    { f: 'purchasePrice', label: 'Land / acquisition', unit: '$' },
    { f: 'constructionCost', label: 'Hard cost', unit: '$' },
    { f: 'ffe', label: 'FF&E and amenities', unit: '$' },
    { f: 'financingCosts', label: 'Financing costs', unit: '$' },
    { f: 'contingencyRate', label: 'Contingency', unit: 'rate' },
    // Blank means the construction type's own timeframe, which is 0 for a
    // stabilised acquisition. Typing a number here is how a reader overrides
    // the works-budget classification the engine reports on timeline.mode.
    { f: 'constructionMonths', label: 'Construction period', unit: 'mo', placeholder: 'construction type default' },
  ],
  revenue: [
    // Relabelled from "Gross revenue". It was always the rent line, and calling
    // it gross revenue is what let other income be folded into it — which
    // quietly passes the 1% rule on parking income.
    { f: 'grossRevenue', label: 'Rental revenue (annual)', unit: '$' },
    { f: 'otherIncome', label: 'Other income (annual)', unit: '$', placeholder: 'laundry, parking, RUBS' },
    { f: 'vacancyRate', label: 'Stabilized vacancy', unit: '%' },
    { f: 'rentGrowth', label: 'Rent growth', unit: 'rate', assumption: true },
    { f: 'leaseUpMonths', label: 'Lease-up', unit: 'mo', placeholder: 'property type default' },
    // Revenue the asset is already producing during works. For a stabilised
    // acquisition the engine defaults this to the full gross revenue, so an
    // empty box here does NOT mean zero — hence the placeholder.
    { f: 'inPlaceRevenue', label: 'In-place revenue', unit: '$', assumption: true,
      placeholder: 'gross revenue when stabilised' },
  ],
  opex: [
    { f: 'operatingExpenseRatio', label: 'OpEx ratio (excl. tax)', unit: '%' },
    { f: 'expenseRecoveryRate', label: 'Expense recovery (NNN)', unit: 'rate' },
    { f: 'expenseGrowth', label: 'Expense growth', unit: 'rate', assumption: true },
    // PROPERTY TAX, in the engine's order of authority: the bill wins, then the
    // assessed value the rate is struck on, then the rate against project cost.
    { f: 'propertyTaxAnnual', label: 'Property tax bill', unit: '$', placeholder: 'derive from rate' },
    { f: 'assessedValue', label: 'Assessed value', unit: '$', placeholder: 'total project cost' },
    { f: 'propertyTaxRate', label: 'Property tax rate', unit: '%', placeholder: 'market rate' },
    {
      f: 'propertyTaxInOpex',
      label: 'Tax inside the OpEx ratio',
      type: 'boolean',
      default: false,
      onLabel: 'the keyed ratio already carries it',
      offLabel: 'tax is charged separately',
      note: (d) => (d.propertyTaxInOpex === true
        ? 'No separate tax is charged. The effective ratio IS the whole load.'
        : null),
    },
    {
      f: 'operatingExpenseIsActual',
      label: 'OpEx is a trailing actual',
      type: 'boolean',
      // Matches the engine: a stabilised acquisition with a keyed in-place
      // revenue is a T-12 underwriting unless the deal says otherwise.
      default: undefined,
      onLabel: 'charged whole, no occupancy adjustment',
      offLabel: 'budgeted at full occupancy, adjusted for occupancy',
      note: () => null,
    },
    {
      f: 'reassessOnSale',
      label: 'Reassess on sale',
      type: 'boolean',
      default: true,
      onLabel: 'assessed at the price paid',
      offLabel: 'carries the existing assessment',
      // The one combination the engine cannot answer: no bill, no assessed
      // value, and no reassessment. The carried-over assessment is a fact about
      // the seller, so the engine strikes the rate on the price instead and
      // reports the figure as an upper bound. Said here, at the input that
      // causes it, rather than only on the model.
      note: (d) => (
        (d.reassessOnSale ?? true) === false
        && d.propertyTaxAnnual === undefined
        && d.assessedValue === undefined
          ? 'No bill and no assessed value: tax is struck on the price, so the figure is an upper bound.'
          : null
      ),
    },
  ],
  financing: [
    { f: 'downPayment', label: 'Equity share', unit: '%' },
    { f: 'interestRate', label: 'All-in rate', unit: '%' },
    { f: 'loanTerm', label: 'Amortization', unit: 'yrs' },
    { f: 'interestOnlyMonths', label: 'Interest-only', unit: 'mo', assumption: true, placeholder: 'through stabilization' },
    { f: 'gpCoInvestShare', label: 'GP co-invest', unit: 'rate' },
  ],
  seller: [
    // `nest` writes into deal.existingDebt, which is the shape
    // assessExistingDebt reads. Stored apart from the deal's OWN financing: the
    // seller's loan is a fact about them, and merging the two would let a
    // seller's 3.2% coupon price our acquisition.
    { f: 'balance', label: 'Existing loan balance', unit: '$', nest: 'existingDebt' },
    { f: 'rate', label: 'Existing rate', unit: '%', nest: 'existingDebt' },
    {
      f: 'rateType', label: 'Rate type', type: 'select', nest: 'existingDebt',
      options: { '': { name: 'Not known' }, fixed: { name: 'Fixed' }, floating: { name: 'Floating' } },
    },
    { f: 'maturityDate', label: 'Maturity date', type: 'date', nest: 'existingDebt' },
    {
      f: 'amortizationYears', label: 'Amortization remaining', unit: 'yrs', nest: 'existingDebt',
      placeholder: '30',
    },
    {
      f: 'interestOnly', label: 'Interest only', type: 'boolean', nest: 'existingDebt',
      default: false, onLabel: 'no principal paid down', offLabel: 'amortizing',
    },
    // The rent study. Per unit per month, which is how a rent comp is quoted.
    { f: 'inPlaceRent', label: 'In-place rent / unit / mo', unit: '$', nest: 'rentStudy' },
    { f: 'marketRent', label: 'Market rent / unit / mo', unit: '$', nest: 'rentStudy' },
    {
      f: 'monthlyRentIncrease', label: 'Lift / unit / mo', unit: '$', nest: 'rentStudy',
      placeholder: 'from the two rents above',
    },
  ],
  exit: [
    { f: 'exitCapRate', label: 'Exit cap', unit: '%' },
    { f: 'entryCapRate', label: 'Entry cap', unit: '%' },
    { f: 'holdPeriod', label: 'Hold period', unit: 'yrs' },
    { f: 'costOfSalePct', label: 'Cost of sale', unit: 'rate', assumption: true },
  ],
};

// The three lender tests, in the order sizeDebt() resolves ties in, so the row
// a reader sees marked as binding is the one the engine actually picked.
const SIZING_TESTS = [
  { key: 'ltc',       label: 'Loan to cost',  limit: (l) => pct(l.maxLTC, 1) },
  { key: 'dscr',      label: 'DSCR',          limit: (l) => mult(l.minDSCR) },
  { key: 'debtYield', label: 'Debt yield',    limit: (l) => pct(l.minDebtYield, 2) },
];

/**
 * A share of a total, where either side may be unknown.
 *
 * `null / 5_000_000` is 0 in JavaScript, so a null numerator renders as a
 * confident 0.0% beside an amount cell that reads n/a — a claim that the line
 * is a vanishing fraction of the deal, made about a figure the engine never
 * computed. Both operands have to be finite for the ratio to mean anything.
 */
const share = (part, whole) =>
  Number.isFinite(part) && Number.isFinite(whole) && whole !== 0 ? part / whole : null;

export default function DealModel({ deal, onChange, posture, onPosture, onOpenReview }) {
  const [group, setGroup] = useState('financing');
  // A refused download reports itself. A button that silently does nothing is
  // indistinguishable from a broken one.
  const [exportError, setExportError] = useState(null);

  const model = useMemo(() => runModel(deal), [deal]);
  const flags = useMemo(() => validate(model, deal), [model, deal]);
  const counts = flagCounts(flags);
  const ov = overrides(deal);
  const flaggedFields = new Set(flags.map((f) => f.field));

  /**
   * Write a field to the one place the engine reads it from.
   *
   * THREE locations, because the engine has three: the deal itself, its
   * `assumptions` bag, and a nested record like `existingDebt` or `rentStudy`
   * that a module takes whole. A value written to the wrong one is not a bug
   * that shows up as an error — it shows up as an input that appears to have
   * been accepted and changes nothing.
   */
  const set = (field, value, isAssumption, nest) => {
    if (nest) {
      const next = { ...(deal[nest] || {}), [field]: value };
      // An emptied nest is removed rather than left as a bag of undefineds:
      // assessExistingDebt distinguishes "no loan terms supplied" from a loan
      // described with blanks, and that distinction is the whole point of
      // URGENCY.UNKNOWN.
      const live = Object.entries(next).filter(([, v]) => v !== undefined && v !== '' && v !== null);
      onChange({ ...deal, [nest]: live.length ? next : undefined });
      return;
    }
    if (isAssumption) {
      onChange({ ...deal, assumptions: { ...(deal.assumptions || {}), [field]: value } });
    } else {
      onChange({ ...deal, [field]: value });
    }
  };

  const { budget, financing, operating, returns } = model;
  const cov = DEFAULT_COVENANTS;

  /**
   * The seller's loan, and my rent study.
   *
   * Both modules were written, tested and then reachable from nothing. Neither
   * feeds a return: the urgency is a fact about the counterparty and the lift
   * is a fact about the upside, and folding either into the model's IRR would
   * be underwriting a phone call.
   *
   * `currentRate` is this deal's own all-in rate, which is the best available
   * proxy for what the seller would refinance INTO today.
   */
  const debtAssessment = useMemo(() => assessExistingDebt({
    existingDebt: deal.existingDebt,
    currentRate: deal.interestRate,
    stabilizedNOI: operating.stabilizedNOI,
    minDSCR: cov.minDSCR,
  }), [deal.existingDebt, deal.interestRate, operating.stabilizedNOI, cov.minDSCR]);

  const lift = useMemo(() => rentLift({
    units: deal.units,
    inPlaceRent: deal.rentStudy?.inPlaceRent,
    marketRent: deal.rentStudy?.marketRent,
    monthlyRentIncrease: deal.rentStudy?.monthlyRentIncrease,
    // The deal's OWN vacancy, not the firm's: a lift is only collected on let
    // units, and this is the occupancy this deal is underwritten at.
    occupancy: 1 - (Number.isFinite(deal.vacancyRate) ? deal.vacancyRate : 0) / 100,
    capRate: deal.exitCapRate,
    operatingExpenseRatio: deal.operatingExpenseRatio,
  }), [deal.units, deal.rentStudy, deal.vacancyRate, deal.exitCapRate, deal.operatingExpenseRatio]);
  // The request comes off the MODEL, which states it on every path including
  // the one where the deal asked and no schedule existed to size against.
  // Reading `deal.sizeDebtToConstraints` is the screen reaching back past the
  // model it was handed to re-derive a fact the model already carries.
  const sized = Boolean(financing.sizingRequested);

  // A covenant verdict is only meaningful once the metric exists. Coercing an
  // unmeasured figure to zero reads it as the worst possible answer and prints
  // 'breaches' under an 'n/a' value, which is a fabricated finding.
  const verdict = (value, limit, ok, fail) =>
    value === null || value === undefined || !Number.isFinite(value) ? 'not measured'
      : value >= limit ? ok : fail;

  // The equity share the sizer actually ran at. runSizedToConstraints computes
  // its own downPayment internally and never writes it back to the deal, so the
  // stored input is the DISCARDED one: on Katy Freeway the field read 35% while
  // the model was funded at 30.74%, a $3.7m overstatement of equity at risk
  // annotated "set by debt sizing". The annotation is only true of this value.
  const equityOfBase = share(financing.equityCommitment, budget.baseProjectCost);
  const sizedEquityShare = sized && equityOfBase !== null ? equityOfBase * 100 : null;

  const spread = operating.developmentSpreadBps;
  const dscr = operating.minStabilizedDSCR;
  const breakEven = operating.breakEvenOccupancy;

  // Whether each IRR on this tile is THE return or merely A root. finance.js
  // solves by bisection and hands back the first bracketed rate; when the flow
  // series turns over more than once several rates satisfy the equation, and
  // the tile used to print that rate in exactly the same type as a settled one.
  // Nothing is rendered when the flag is null — an incomplete model established
  // no series and therefore no doubt either.
  const leveredQ = irrQualification(returns.irrDiagnostics, 'levered');
  const unleveredQ = irrQualification(returns.irrDiagnostics, 'unlevered');
  const irrNote = `unlevered ${pct(returns.unleveredIRR)}${irrMarkText(unleveredQ)}`;

  const metrics = [
    {
      k: 'Levered IRR',
      v: `${pct(returns.leveredIRR)}${irrMarkText(leveredQ)}`,
      // The strip titles the whole tile with `${k}: ${v} — ${n}`, so the
      // explanation has to be text rather than a node or it stringifies to
      // [object Object] in the tooltip.
      // IRR_SHORT rather than the full sentence: the tile has no room for it,
      // and the footnote under the strip carries the whole qualification. It is
      // the module's own wording, so the mark means one thing across the app.
      n: leveredQ || unleveredQ ? `${irrNote} · ${IRR_SHORT}` : irrNote,
    },
    { k: 'Equity multiple', v: mult(returns.equityMultiple), n: `${money(returns.totalDistributions)} distributed` },
    {
      k: 'Yield on cost', v: pct(operating.yieldOnCost, 2),
      // A model with no schedule reports no stabilization month, and the bare
      // interpolation printed the string "mo null" onto the tile. Month 0 is a
      // real month (the closing), so this cannot fall back to a number either.
      n: operating.stabilizationMonth === null || operating.stabilizationMonth === undefined
        ? `stabilized NOI ÷ TDC · stabilization ${NA}`
        : `stabilized NOI ÷ TDC · mo ${operating.stabilizationMonth}`,
    },
    {
      // Deliberately adjacent to yield on cost and never merged with it: one
      // prices income already in place against what is paid for it, the other
      // prices stabilised income against everything spent to get there. The
      // tile stays on screen when the metric does not apply so a reader learns
      // that ground-up has no going-in yield rather than hunting for the tile.
      k: 'Going-in cap', v: pct(operating.goingInCapRate, 2),
      n: goingInNote(operating),
    },
    {
      k: 'Dev spread', v: spread === null ? NA : bps(spread),
      n: `min ${cov.minDevSpreadBps} bps · ${verdict(spread, cov.minDevSpreadBps, 'clears', 'short')}`,
      tone: spread !== null && spread < cov.minDevSpreadBps ? 'neg' : '',
    },
    {
      k: 'DSCR stabilized', v: mult(dscr),
      n: `covenant ${mult(cov.minDSCR)} · ${verdict(dscr, cov.minDSCR, 'clears', 'breaches')}`,
      tone: dscr !== null && dscr < cov.minDSCR ? 'neg' : '',
    },
    {
      // A ratio on the model, not a percent — pct() does the conversion. It is
      // null for an asset with no rentable income, where there is no occupancy
      // to solve for, and 0% would claim the building pays for itself empty.
      //
      // Both of validation.js's rules are tested here, not just the ceiling.
      // Testing the ceiling alone printed "clears" with no negative tone on
      // deals where validate() raised an ERROR — a break-even 12 points above
      // the occupancy the deal itself underwrites still sits under an 80%
      // ceiling. In Grid posture the Validation panel is hidden and this tile
      // is the only break-even statement on the screen, so a tile that
      // disagrees with the flag list is the whole answer a reader gets.
      k: 'Break-even occupancy', v: pct(breakEven, 1),
      n: breakEvenNote(operating, cov),
      tone: breakEvenBreach(operating, cov).breached ? 'neg' : '',
    },
    {
      // P2's output, which had nowhere to appear. The ratio keyed on the form
      // EXCLUDES property tax; a reader who takes it for the whole load
      // understates outgoings by the entire tax bill — 2.81% of basis in Harris
      // County. Both are on the tile so neither can be mistaken for the other.
      k: 'Expense ratio, effective', v: pct(operating.effectiveExpenseRatio, 1),
      n: taxNote(operating, deal),
      // A figure that excludes tax entirely is not a lesser worry than one
      // struck on an uncertain basis; it is a bigger one.
      tone: operating.propertyTaxBasisUnknown || operating.propertyTaxStatus === 'unstated' ? 'neg' : '',
    },
  ];

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '12px', height: '100%' }}>
      {/* Assumption band. Horizontal across the top, per wireframe 1e. */}
      <div className="panel">
        <div className="panel-hd" style={{ gap: '4px' }}>
          {GROUPS.map((g) => (
            <button
              key={g.key}
              className={`btn ghost ${g.key === group ? 'on' : ''}`}
              style={{ height: '24px', fontSize: '11.5px' }}
              onClick={() => setGroup(g.key)}
            >
              {g.label}
            </button>
          ))}
          <span className="spacer" />
          {ov.length > 0 && (
            <span className="chip acc" title={ov.map((o) => o.field).join(', ')}>
              {ov.length} firm default{ov.length === 1 ? '' : 's'} overridden
            </span>
          )}
          <span className="chip">{FIRM_DEFAULTS.version}</span>
          {/*
            P6. One deal as a file, so it can be moved to a colleague, a laptop
            or a ticket. No BOM and an application/json type: this is a record a
            machine reads back, not a spreadsheet Excel opens.
          */}
          <button
            className="btn ghost"
            style={{ height: '24px', fontSize: '11.5px' }}
            title="Save this deal as a file"
            onClick={() => {
              const { ok, reason } = downloadText(
                dealFileName(deal),
                serializeDealFile(deal),
                { bom: false, type: 'application/json' },
              );
              setExportError(ok ? null : reason);
            }}
          >
            Export deal
          </button>
          <Seg
            options={[{ value: 'form', label: 'Form' }, { value: 'grid', label: 'Grid' }]}
            value={posture}
            onChange={onPosture}
          />
        </div>
        <div className="panel-bd cols" style={{ '--cols': 5 }}>
          {group === 'all' ? <AssumptionLedger deal={deal} onSet={set} /> : FIELDS[group].map((spec) => (
            <Field
              key={spec.f}
              spec={spec}
              deal={deal}
              flagged={flaggedFields.has(spec.f)}
              // Constrained sizing derives the equity share from the loan the
              // credit box supports, so the input no longer drives anything.
              // Leaving it live would let an analyst retype it and watch the
              // model refuse to move.
              superseded={sized && spec.f === 'downPayment'}
              supersededValue={spec.f === 'downPayment' ? sizedEquityShare : null}
              onSet={set}
            />
          ))}
        </div>
      </div>

      {exportError && (
        <p className="warn">
          {exportError === 'unsupported'
            ? 'This browser will not accept a download, so the deal file could not be saved.'
            : 'The browser refused the download. Check that downloads are allowed for this site.'}
        </p>
      )}

      <MetricStrip items={metrics} />

      <SellerPosition debt={debtAssessment} lift={lift} units={deal.units} />

      {(leveredQ || unleveredQ) && (
        <div className="dim2 footnote">{IRR_FOOTNOTE}</div>
      )}

      <div className="split fill" style={{ '--split': posture === 'grid' ? '1fr' : '1.55fr 1fr' }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: '12px', minHeight: 0 }}>
          <Panel
            title="Sources & uses"
            right={<span className="dim" style={{ fontSize: '11px' }}>{money(budget.totalProjectCost)} total development cost</span>}
            flush
          >
            <SourcesUses model={model} deal={deal} />
          </Panel>
          <Panel title="Draw curve" right={<span className="dim" style={{ fontSize: '11px' }}>
            {/* Two different series, so each is named. The curve plots the
                construction draw; returns.peakEquity is the deepest cumulative
                equity outflow over the WHOLE hold, which on most deals falls
                after the last plotted month. Captioning the chart with it
                unlabelled put a value the curve never reaches, at a month index
                off the right of it, on the chart's own header. */}
            drawn <span className="num">{money(constructionEquity(model))}</span> by month {model.timeline.constructionMonths}
            {' · peak equity '}<span className="num">{money(returns.peakEquity)}</span>
            {peakMonth(model) === null ? '' : <> at month {peakMonth(model)}
              {peakMonth(model) > model.timeline.constructionMonths ? ' (past this chart)' : ''}</>}
          </span>}>
            <DrawCurve model={model} />
          </Panel>
          <Panel
            title="Debt sizing"
            right={
              <>
                {sized && financing.sizing && !financing.sizing.converged && (
                  <span className="chip warn" title={`${financing.sizing.passes} passes`}>not converged</span>
                )}
                <Seg
                  options={[{ value: 'equity', label: 'Equity share' }, { value: 'constrained', label: 'Credit box' }]}
                  value={sized ? 'constrained' : 'equity'}
                  onChange={(v) => onChange({ ...deal, sizeDebtToConstraints: v === 'constrained' })}
                />
              </>
            }
            flush
          >
            <DebtSizing model={model} deal={deal} sized={sized} />
          </Panel>
        </div>

        {posture !== 'grid' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '12px', minHeight: 0 }}>
            <Panel
              title="Validation"
              right={<span className={`chip ${counts.error ? 'neg' : counts.warning ? 'warn' : 'pos'}`}>
                {counts.error + counts.warning + counts.info || 0} flag{counts.error + counts.warning + counts.info === 1 ? '' : 's'}
              </span>}
              flush
            >
              <FlagList flags={flags} onJump={(field) => {
                const g = GROUPS.find((x) => FIELDS[x.key].some((s) => s.f === field));
                if (g) setGroup(g.key);
              }} />
            </Panel>
            <Panel title="Capital stack" flush>
              <CapitalStack model={model} />
            </Panel>
          </div>
        )}
      </div>

      {/* Only with a server: documents live in the tenant's database, and in
          single-user mode there is nowhere to put one. No placeholder list is
          shown instead, because a fake document is a fabricated source. */}
      {isMultiTenant() && deal?.id && <DealDocuments dealId={deal.id} onOpenReview={onOpenReview} />}
    </div>
  );
}

/**
 * The tile's note, from validation.js's own verdict rather than a second
 * implementation of it — so the tile and the flag list beside it cannot reach
 * different conclusions about the same metric.
 */
/**
 * What the effective expense ratio is made of, and when it is only a bound.
 *
 * `propertyTaxBasisUnknown` is the engine's own flag for the one combination it
 * cannot answer — no bill, no assessed value, no reassessment — and it had no
 * reader anywhere in the app. An upper bound presented as the figure is the
 * kind of number that gets taken to committee.
 */
function taxNote(operating, deal) {
  const tax = operating.stabilizedPropertyTax;
  const basis = operating.opexBasis === 'actual' || operating.opexBasis === 'actual, stated'
    ? 'actual, charged whole'
    : 'budgeted, adjusted for occupancy';
  const keyed = Number.isFinite(deal.operatingExpenseRatio)
    ? `keyed ${num(deal.operatingExpenseRatio, 1)}% (${basis})`
    : `keyed ratio (${basis})`;

  // Five answers, because there are five. A rate of zero used to render as a
  // tax of zero with no comment, which is right for a jurisdiction that levies
  // none and badly wrong for a listing whose expenses are quoted with tax
  // bundled inside them — the case it is actually used for.
  if (operating.propertyTaxStatus === 'in-opex') {
    return `${keyed} · tax is inside that ratio, not separated — this figure IS the whole load`;
  }
  if (operating.propertyTaxStatus === 'unstated') {
    return `${keyed} · NO TAX of any kind is in this figure: no bill, no assessed value, no rate`;
  }
  if (operating.propertyTaxBasisUnknown) {
    return `${keyed} · tax ${money0(tax)} struck on the price — upper bound, no basis supplied`;
  }
  return `${keyed} · incl. tax ${money0(tax)}`;
}

function breakEvenNote(operating, cov) {
  const v = breakEvenBreach(operating, cov);
  if (v.breakEven === null) return 'no potential rent to solve for';
  const ceiling = `ceiling ${pct(v.ceiling, 0)}`;
  if (v.overCeiling) return `${ceiling} · breaches`;
  // Named for the test it actually failed. "breaches" against a ceiling the
  // number is plainly under sends the reader hunting for the wrong limit.
  if (v.noCushion) return `${ceiling} · no cushion over ${pct(v.underwrittenOcc, 1)} underwritten`;
  if (v.cushion === null) return `${ceiling} · clears`;
  return `${ceiling} · ${bps(v.cushion * 10000, true)} cushion`;
}

/**
 * Cumulative equity drawn by the end of construction — what the curve plots.
 * Null, not zero, with no schedule to draw from: "nothing was drawn" and "there
 * is no schedule" are different claims, and money() renders null as n/a.
 */
function constructionEquity(model) {
  if (!model.months.length) return null;
  const C = Math.min(model.timeline.constructionMonths, model.months.length);
  let cum = 0;
  for (let i = 0; i < C; i++) cum += model.months[i].equityDraw;
  return cum;
}

function peakMonth(model) {
  if (!model.months.length) return null;
  let cum = 0;
  let min = 0;
  let at = 0;
  model.months.forEach((m, i) => {
    cum += m.equityFlow;
    if (cum < min) { min = cum; at = i; }
  });
  return at + 1;
}

/**
 * Why the going-in cap reads as it does.
 *
 * When the metric does not exist the note has to name the reason, because a
 * bare 'n/a' beside a populated yield on cost reads as a defect in the model
 * rather than as a property of the deal.
 */
const GOING_IN_UNAVAILABLE = {
  'ground-up': 'ground-up · no income in place',
  'no-in-place-income': 'no in-place income underwritten',
  'no-acquisition-basis': 'no acquisition basis to price',
  'no-revenue-base': 'no rent roll to price occupancy against',
};

function goingInNote(operating) {
  if (operating.goingInCapRate !== null) {
    return `${money(operating.goingInNOI)} in-place NOI ÷ ${money(operating.acquisitionBasis)} basis`;
  }
  // The reason comes off the model, which is the only thing that knows which of
  // the three tests actually failed; re-deriving it here is how a screen ends up
  // calling a tenant-improvement deal ground-up.
  return GOING_IN_UNAVAILABLE[operating.goingInCapUnavailable] ?? 'not measured on this deal';
}

/**
 * The lender's three tests, and which one actually decided the loan.
 *
 * The binding test is the point of the panel: an LTC-bound deal is solved with
 * more equity, a coverage-bound deal is not solved with equity at all, and the
 * loan amount alone does not tell them apart.
 */
function DebtSizing({ model, deal, sized }) {
  const { financing, operating, budget } = model;
  const limits = { ...DEFAULT_DEBT_SIZING, ...(deal.debtSizing || {}) };
  const sizing = financing.sizing;
  // Constrained mode with no sizing result means the model never reached a
  // schedule to size against; reporting the equity-share loan there would
  // attribute an unsized number to the credit box.
  const constraints = sizing ? sizing.constraints : null;

  // In equity-share mode the same three tests are still worth reading, but as
  // outcomes rather than limits: what the loan the input produced measures at.
  // Each carries whether it is OUTSIDE the limit beside it, because a loan
  // outside the credit box otherwise renders identically to one inside it and
  // the column then reads as three unrelated statistics.
  const achieved = {
    ltc: { text: pct(financing.ltc, 1), out: financing.ltc !== null && financing.ltc > limits.maxLTC },
    dscr: {
      text: mult(operating.minStabilizedDSCR),
      out: operating.minStabilizedDSCR !== null && operating.minStabilizedDSCR < limits.minDSCR,
    },
    debtYield: {
      text: pct(operating.debtYield, 2),
      out: operating.debtYield !== null && operating.debtYield < limits.minDebtYield,
    },
  };
  // An unmeasurable LTC leaves the equity residual unmeasurable too — 100%
  // equity is a different claim from "cost unknown".
  const equityShare = financing.ltc === null ? null : 1 - financing.ltc;
  // The equity share the model actually RAN at, on the input field's own
  // denominator (base cost, before the interest reserve). `1 - ltc` is a third
  // number — equity over TOTAL cost — and quoting the two under one name is how
  // this panel and the Financing band came to disagree by four points.
  const equityShareOfBase = share(financing.equityCommitment, budget.baseProjectCost);

  return (
    <div>
      <table className="grid">
        <thead>
          <tr>
            <th>Lender test</th>
            <th className="r">Limit</th>
            <th className="r">{sized ? 'Supports' : 'Measures'}</th>
          </tr>
        </thead>
        <tbody>
          {SIZING_TESTS.map((t) => {
            const binds = sized && sizing && sizing.bindingConstraint === t.key;
            return (
              <tr key={t.key}>
                <td className={binds ? 'name acc' : 'name'}>
                  {t.label}
                  {binds && <span className="chip acc" style={{ marginLeft: '7px' }}>binds</span>}
                </td>
                <td className="r num dim">{t.limit(limits)}</td>
                <td className={`r num ${binds ? 'acc' : ''} ${!sized && achieved[t.key].out ? 'neg' : ''}`}>
                  {sized
                    ? (constraints ? money0(constraints[t.key]) : NA)
                    : <>{achieved[t.key].text}{achieved[t.key].out && <span className="dim2"> outside</span>}</>}
                </td>
              </tr>
            );
          })}
          <tr className="total">
            <td>Permanent balance</td>
            {/* In sized mode the rows above carry dollar limits, so the loan's
                own LTC is new information here; in equity mode the LTC row
                already reports it and the equity residual is what is missing. */}
            <td className="r num dim">
              {sized ? `${pct(financing.ltc, 1)} of total cost` : `${pct(equityShare, 1)} equity of total cost`}
            </td>
            {/* No `model.incomplete` guard: the engine reports an unmodelled
                permanent balance as null and money0 renders null as n/a, so a
                guard here would be the screen restating a claim the engine now
                makes for itself. */}
            <td className="r num">{money0(financing.permanentLoanBalance)}</td>
          </tr>
        </tbody>
      </table>
      <div className="dim2 footnote" style={{ padding: 'var(--s-3)' }}>
        {sized
          ? sizing && sizing.honoured
            ? <>Sized to the smallest of the three tests. Equity is the residual — the {' '}
                <span className="num">{pct(equityShareOfBase, 1)}</span> equity share is an output here, not an input.
                {!sizing.converged && ' The basis-to-loan feedback did not settle within the pass limit; treat the balance as approximate.'}</>
            : 'No test could be evaluated on this deal, so no loan can be sized to the credit box.'
          : <>Loan falls out of the equity share input. Switch to <span className="acc">Credit box</span> to size to the binding lender test instead.</>}
      </div>
    </div>
  );
}

/**
 * Where each figure the model is running actually came from.
 *
 * FOUR PROVENANCES, and the difference between them is the whole point:
 *
 *   keyed          somebody typed it for this deal
 *   firm default   FIRM_DEFAULTS supplied it, by property type
 *   engine default the engine filled it from the construction or property type,
 *                  and the form shows a placeholder rather than a value
 *   not set        nothing supplies it and the engine treats it as absent
 *
 * A reader checking an underwriting wants to know which of their numbers they
 * chose. Collapsing "keyed 6.5%" and "defaulted to 6.5%" into one column makes
 * a deal look deliberately underwritten when half of it is house assumptions —
 * which is exactly how a firm default ends up quoted to a committee as a view.
 */
const URGENCY_LABEL = {
  [URGENCY.UNKNOWN]: 'Not assessed',
  [URGENCY.NONE]: 'No pressure',
  [URGENCY.WATCH]: 'Watch',
  [URGENCY.HIGH]: 'High',
};

const URGENCY_TONE = {
  [URGENCY.UNKNOWN]: 'dim2',
  [URGENCY.NONE]: 'pos',
  [URGENCY.WATCH]: 'warn',
  [URGENCY.HIGH]: 'neg',
};

/**
 * Why they might sell, and what the upside is worth.
 *
 * Two panels' worth of facts about a deal that are NOT underwriting. Shown
 * together because they answer the same question — is this worth a call — and
 * kept out of the metric strip because neither is a return.
 *
 * "Not assessed" is a reading, not a blank. `assessExistingDebt` returns
 * URGENCY.UNKNOWN when no loan terms were supplied, and the whole reason that
 * state exists is that "we did not look" and "we looked and the seller is
 * comfortable" are opposite conclusions.
 */
function SellerPosition({ debt, lift, units }) {
  return (
    <div className="split top">
      <Panel title="Seller position">
        <div className="row gap" style={{ alignItems: 'baseline' }}>
          <span className={`chip ${URGENCY_TONE[debt.urgency] === 'dim2' ? '' : URGENCY_TONE[debt.urgency]}`}>
            {URGENCY_LABEL[debt.urgency] ?? debt.urgency}
          </span>
          {debt.freeAndClear && <span className="chip">Free and clear</span>}
          {debt.monthsToMaturity !== null && (
            <span className="dim2">{debt.monthsToMaturity} months to maturity</span>
          )}
          {debt.rateGapBps !== null && (
            <span className="dim2">
              {debt.rateGapBps > 0 ? '+' : ''}{bps(debt.rateGapBps)} against today
            </span>
          )}
        </div>
        {/* EVERY reason, not the worst one. A floating loan that also cannot be
            refinanced out of the asset is two problems, and a reader who sees
            one of them makes a different call. */}
        <ul style={{ margin: '8px 0 0', paddingLeft: '16px', fontSize: '11px', color: 'var(--text-3)' }}>
          {debt.reasons.map((r) => <li key={r}>{r}</li>)}
        </ul>
        {debt.refinanceSupportable === false && (
          <p className="warn" style={{ marginTop: '6px' }}>
            A refinance at today&apos;s rate does not clear {mult(DEFAULT_COVENANTS.minDSCR)} on this
            NOI{debt.refinanceDSCR === null ? '' : ` (${mult(debt.refinanceDSCR)})`}. More equity does
            not fix that.
          </p>
        )}
      </Panel>

      <Panel title="Rent lift">
        {lift.hasUpside === null ? (
          <p className="note">
            Key an in-place and a market rent, or a lift per unit, to price the upside.
            {Number.isFinite(units) && units > 0 ? '' : ' A unit count is needed too.'}
          </p>
        ) : lift.hasUpside === false ? (
          <p className="note">In-place rent is at or above market, so there is no lift to capitalise.</p>
        ) : (
          <>
            <MetricStrip
              items={[
                { k: 'Lift / unit / mo', v: money0(lift.monthlyLiftPerUnit) },
                { k: 'Value created, net', v: money0(lift.netValueCreated), n: 'after expenses, at the exit cap' },
                { k: 'Value created, gross', v: money0(lift.grossValueCreated), n: 'the seminar formula' },
              ]}
            />
            {/*
              The gap between the two figures, stated. The formula everyone
              quotes capitalises the RENT, not the NOI, so it overstates the
              value created by the whole expense load. Reporting only the gross
              number is how a 40%-opex asset gets sold on a figure two thirds
              too high.
            */}
            {lift.overstatementPct !== null && (
              <p className="note">
                The gross figure overstates the net by {pct(lift.overstatementPct / 100, 0)} — it
                capitalises rent rather than NOI, so it ignores the expenses the extra rent carries.
              </p>
            )}
          </>
        )}
        {lift.reasons.map((r) => (
          <p key={r} className="prov" style={{ fontSize: '10.5px' }}>{r}</p>
        ))}
      </Panel>
    </div>
  );
}

function AssumptionLedger({ deal, onSet }) {
  const rows = [];
  for (const g of GROUPS) {
    if (g.key === 'all') continue;
    for (const spec of FIELDS[g.key]) {
      if (spec.type === 'text' || spec.type === 'select' || spec.type === 'boolean') continue;
      if (spec.type === 'date' || spec.nest) continue;
      const stored = spec.assumption ? deal.assumptions?.[spec.f] : deal[spec.f];
      const def = firmDefault(spec.f, deal.propertyType);
      const keyed = stored !== undefined && stored !== null;
      const overridden = keyed && def !== undefined && Math.abs(stored - def) > 1e-9;
      rows.push({
        group: g.label,
        spec,
        value: keyed ? stored : def,
        source: keyed
          ? (overridden ? 'keyed' : 'keyed, at the firm default')
          : def !== undefined ? 'firm default'
            : spec.placeholder ? `engine default — ${spec.placeholder}` : 'not set',
        overridden,
        resettable: overridden ? def : null,
      });
    }
  }

  const show = (row) => {
    if (row.value === undefined || row.value === null) return NA;
    if (row.spec.unit === 'rate') return pct(row.value, 2);
    if (row.spec.unit === '$') return money0(row.value);
    if (row.spec.unit === '%') return `${num(row.value, 2)}%`;
    return `${num(row.value, row.value % 1 ? 2 : 0)}${row.spec.unit ? ` ${row.spec.unit}` : ''}`;
  };

  return (
    <div style={{ gridColumn: '1 / -1' }}>
      <table className="grid">
        <thead>
          <tr>
            <th>Group</th>
            <th>Assumption</th>
            <th className="r">Running</th>
            <th>Source</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={`${row.group}:${row.spec.f}`}>
              <td className="dim2">{row.group}</td>
              <td>{row.spec.label}</td>
              <td className="r num">{show(row)}</td>
              <td className={row.overridden ? 'acc' : 'dim2'}>{row.source}</td>
              <td>
                {row.resettable !== null && (
                  <button
                    className="btn ghost"
                    style={{ height: '16px', padding: '0 6px', fontSize: '10px' }}
                    onClick={() => onSet(row.spec.f, row.resettable, Boolean(row.spec.assumption))}
                  >
                    reset to {row.spec.unit === 'rate' ? pct(row.resettable, 2) : num(row.resettable, 2)}
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Field({ spec, deal, flagged, superseded, supersededValue = null, onSet }) {
  const isAssumption = Boolean(spec.assumption);
  const nest = spec.nest ?? null;
  const stored = nest ? deal[nest]?.[spec.f]
    : isAssumption ? deal.assumptions?.[spec.f]
      : deal[spec.f];
  // A nested record is a module's own input shape and has no firm default: the
  // firm has a view on our vacancy rate, not on the seller's loan balance.
  const def = nest ? undefined : firmDefault(spec.f, deal.propertyType);
  const write = (value) => onSet(spec.f, value, isAssumption, nest);
  // Show the effective value. A field carrying only the firm default must
  // render that default, not an empty box that reads as "unset".
  const raw = stored ?? def;
  const isOverride = def !== undefined && stored !== undefined && Math.abs(stored - def) > 1e-9;

  if (spec.type === 'select') {
    return (
      <div className="field">
        <label>{spec.label}</label>
        {/* The visible label is a sibling, not a wrapper and with no `for`, so
            nothing connects the two for a screen reader: it announced a bare
            combo box. Same for the free-text and numeric fields below. */}
        <select className="inp" aria-label={spec.label} value={stored ?? ''} onChange={(e) => write(e.target.value)}>
          {Object.entries(spec.options).map(([k, v]) => <option key={k} value={k}>{v.name}</option>)}
        </select>
      </div>
    );
  }
  if (spec.type === 'date') {
    return (
      <div className="field">
        <label>{spec.label}</label>
        <input
          className="inp"
          type="date"
          aria-label={spec.label}
          value={stored ?? ''}
          onChange={(e) => write(e.target.value || undefined)}
        />
      </div>
    );
  }
  if (spec.type === 'boolean') {
    // `?? spec.default` rather than `|| false`: an explicit false is a decision
    // the reader made and must survive a re-render, which `||` would discard.
    const checked = stored ?? spec.default ?? false;
    const note = spec.note?.(deal) ?? null;
    return (
      <div className="field">
        <label>{spec.label}</label>
        <label className="note" style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: '6px' }}>
          <input
            type="checkbox"
            aria-label={spec.label}
            checked={checked}
            onChange={(e) => write(e.target.checked)}
          />
          {checked ? spec.onLabel : spec.offLabel}
        </label>
        {note && <span className="override">{note}</span>}
      </div>
    );
  }
  if (spec.type === 'text') {
    return (
      <div className="field">
        <label>{spec.label}</label>
        <input className="inp" aria-label={spec.label} value={stored ?? ''} onChange={(e) => write(e.target.value)} />
      </div>
    );
  }

  const stale = spec.unit === 'rate' && typeof raw === 'number' ? raw * 100 : raw;
  // A superseded field shows the value the engine used, not the input the
  // engine discarded — otherwise the box, its own annotation and the panel that
  // states the derived share are three different numbers for one quantity.
  const derived = superseded && typeof supersededValue === 'number' && Number.isFinite(supersededValue);
  const display = derived ? Number(supersededValue.toFixed(2)) : stale;
  return (
    <div className="field">
      <label>
        {spec.label}
        {spec.unit && spec.unit !== 'rate' && spec.unit !== '$' && <span className="dim2"> ({spec.unit})</span>}
        {spec.unit === 'rate' && <span className="dim2"> (%)</span>}
      </label>
      <input
        className={`inp ${flagged ? 'flag' : ''}`}
        type="number"
        aria-label={spec.unit === 'rate' ? `${spec.label} (%)` : spec.unit && spec.unit !== '$' ? `${spec.label} (${spec.unit})` : spec.label}
        disabled={superseded}
        // Dimmed explicitly rather than left to the browser's disabled styling,
        // which is tuned for light chrome and washes out on this palette.
        style={superseded ? { opacity: 0.5 } : undefined}
        value={display ?? ''}
        placeholder={spec.placeholder}
        onChange={(e) => {
          const v = e.target.value === '' ? undefined : Number(e.target.value);
          write(spec.unit === 'rate' && v !== undefined ? v / 100 : v);
        }}
      />
      {superseded ? (
        <span className="note">
          {derived ? <>set by debt sizing · input {num(stale, 1)} unused</> : 'set by debt sizing'}
        </span>
      ) : isOverride ? (
        <span className="override">
          firm default {spec.unit === 'rate' ? pct(def, 2) : num(def, def % 1 ? 2 : 0)}
          {' · '}
          <button
            className="btn ghost"
            style={{ height: '14px', padding: 0, fontSize: '10px', border: 0, color: 'var(--accent-bright)' }}
            onClick={() => write(def)}
          >reset</button>
        </span>
      ) : def !== undefined ? (
        <span className="note">firm default</span>
      ) : null}
    </div>
  );
}

function SourcesUses({ model, deal }) {
  const { budget } = model;
  const perUnit = deal.units > 0 ? deal.units : null;
  // Not `|| 1`: that renders a share of an unknown total as a confident 0.0%
  // beside an amount cell that reads n/a. pct() renders the resulting non-finite
  // ratio as n/a instead.
  const denom = budget.totalProjectCost > 0 ? budget.totalProjectCost : null;
  return (
    <table className="grid">
      <thead>
        <tr>
          <th>Use</th>
          <th className="r">$000</th>
          <th className="r">{perUnit ? '$/unit' : '$/sf'}</th>
          <th className="r">% TDC</th>
        </tr>
      </thead>
      <tbody>
        {budget.lines.map((l) => (
          <tr key={l.key}>
            <td>{l.label}</td>
            <td className="r num">{thousands(l.amount)}</td>
            <td className="r num dim">{unitCost(l.amount, perUnit, deal.buildingSize)}</td>
            <td className="r num dim">{pct(share(l.amount, denom), 1)}</td>
          </tr>
        ))}
        <tr className="total">
          <td>Total development cost</td>
          <td className="r num">{thousands(budget.totalProjectCost)}</td>
          <td className="r num">{unitCost(budget.totalProjectCost, perUnit, deal.buildingSize)}</td>
          <td className="r num">100%</td>
        </tr>
      </tbody>
    </table>
  );
}

function unitCost(amount, units, sf) {
  const d = units || sf;
  if (!d) return NA;
  return Math.round(amount / d).toLocaleString('en-US');
}

function CapitalStack({ model }) {
  const { financing, budget } = model;
  // A `|| 1` denominator turns an unknown total into a confident 0% width and a
  // confident 0.0% label beside an 'n/a' amount. With no total there is no
  // stack to draw.
  const total = budget.totalProjectCost > 0 ? budget.totalProjectCost : null;
  const parts = [
    { label: 'Senior debt', amount: financing.permanentLoanBalance, color: 'var(--accent)' },
    { label: 'LP equity', amount: financing.lpEquity, color: 'var(--accent-dim)' },
    { label: 'GP co-invest', amount: financing.gpCoInvest, color: 'var(--text-4)' },
  ];
  return (
    <div style={{ padding: '14px' }}>
      <div style={{ display: 'flex', height: '8px', borderRadius: '4px', overflow: 'hidden', marginBottom: '12px' }}>
        {parts.map((p) => (
          <div key={p.label} style={{ width: `${(share(p.amount, total) ?? 0) * 100}%`, background: p.color }} />
        ))}
      </div>
      {parts.map((p) => (
        <div key={p.label} style={{ display: 'flex', alignItems: 'center', gap: '8px', padding: '4px 0', fontSize: '12px' }}>
          <span style={{ width: '8px', height: '8px', borderRadius: '2px', background: p.color, flex: 'none' }} />
          <span className="dim">{p.label}</span>
          <span className="spacer" />
          <span className="num">{money0(p.amount)}</span>
          <span className="num dim2" style={{ width: '44px', textAlign: 'right' }}>{pct(share(p.amount, total), 1)}</span>
        </div>
      ))}
    </div>
  );
}

/** Cumulative equity and debt drawn across the construction period. */
function DrawCurve({ model }) {
  // Bounded by the months that EXIST, not by the timeline's construction count.
  // A degenerate model (hold period cleared to 0) reports constructionMonths 18
  // with an empty months array, so the loop below indexed undefined and threw —
  // an uncaught render error that white-screened the entire application, rail
  // and all, from one keystroke in the Exit band.
  const C = Math.min(model.timeline.constructionMonths, model.months.length);
  if (C < 2) {
    return <div className="empty">
      {model.timeline.constructionMonths ? 'No draw schedule to plot.' : 'No construction period.'}
    </div>;
  }
  const w = 100;
  const h = 92;
  let cumEq = 0;
  const eq = [];
  const debt = [];
  for (let i = 0; i < C; i++) {
    cumEq += model.months[i].equityDraw;
    eq.push(cumEq);
    debt.push(model.months[i].loanBalance);
  }
  const max = Math.max(...eq, ...debt, 1);
  const path = (arr) => arr
    .map((v, i) => `${i ? 'L' : 'M'}${((i / (C - 1)) * w).toFixed(2)},${(h - (v / max) * h).toFixed(2)}`)
    .join(' ');

  return (
    <div>
      <svg viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" style={{ width: '100%', height: '92px', display: 'block' }}>
        <path d={`${path(eq)} L${w},${h} L0,${h} Z`} fill="var(--accent-wash)" />
        <path d={path(eq)} fill="none" stroke="var(--accent-bright)" strokeWidth="0.8" vectorEffect="non-scaling-stroke" />
        <path d={path(debt)} fill="none" stroke="var(--text-4)" strokeWidth="0.8" strokeDasharray="3 2" vectorEffect="non-scaling-stroke" />
      </svg>
      <div style={{ display: 'flex', gap: '16px', marginTop: '8px', fontSize: '10.5px', color: 'var(--text-4)' }}>
        <span><span className="acc">—</span> cumulative equity</span>
        <span>--- cumulative debt draw</span>
        <span className="spacer" />
        <span>Construction {C}mo · lease-up {model.timeline.leaseUpMonths}mo · hold {(model.timeline.operatingMonths / 12).toFixed(0)}yr</span>
      </div>
    </div>
  );
}

/**
 * What the server's refusal codes mean, in words an analyst can act on. An
 * unknown code is shown as itself rather than guessed at.
 */
const UPLOAD_ERRORS = {
  not_pdf: 'That file is not a PDF.',
  unsupported_media_type: 'That file is not a PDF.',
  empty: 'That file is empty.',
  too_large: 'That file is over the 25MB limit.',
  pdf_encrypted: 'That PDF is password protected. Remove the password and upload it again.',
  pdf_unreadable: 'That PDF could not be read.',
  pdf_too_many_pages: 'That PDF has more pages than the limit.',
  duplicate: 'That file is already attached to this deal.',
  filename_required: 'The file has no name.',
  forbidden: 'Your role cannot upload documents.',
  not_found: 'This deal was not found.',
};
const errorText = (err) => UPLOAD_ERRORS[err?.code] || `Upload failed (${err?.code || err?.message || 'unknown error'}).`;

const sizeText = (bytes) => (Number.isFinite(bytes)
  ? (bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`)
  : NA);

/**
 * The deal's documents: an upload control and the list the server returns.
 * Only rendered in multi-tenant mode. Nothing is extracted here yet; this is
 * intake only, and the list says what was stored, including when a PDF had no
 * text layer at all.
 */
export function DealDocuments({ dealId, onOpenReview }) {
  // null until the server has answered: an empty array would claim the deal
  // has no documents before anyone has asked.
  const [docs, setDocs] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const [uploadError, setUploadError] = useState(null);
  const [busy, setBusy] = useState(false);
  const input = useRef(null);

  useEffect(() => {
    let live = true;
    setDocs(null);
    setLoadError(null);
    api.listDocuments(dealId)
      .then((list) => { if (live) setDocs(list); })
      .catch((err) => { if (live) setLoadError(err?.code || 'unreachable'); });
    return () => { live = false; };
  }, [dealId]);

  const onFile = async (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    setBusy(true);
    setUploadError(null);
    try {
      const meta = await api.uploadDocument(dealId, file);
      setDocs((prev) => [...(prev || []), meta]);
    } catch (err) {
      setUploadError(errorText(err));
    } finally {
      setBusy(false);
      if (input.current) input.current.value = '';
    }
  };

  return (
    <Panel
      title="Documents"
      right={
        <label className="btn ghost" style={{ height: '24px', fontSize: '11.5px' }}>
          {busy ? 'Uploading' : 'Upload PDF'}
          <input
            ref={input}
            type="file"
            accept="application/pdf,.pdf"
            aria-label="Upload PDF"
            style={{ display: 'none' }}
            disabled={busy}
            onChange={onFile}
          />
        </label>
      }
      flush
    >
      {uploadError && <div className="deal-docs-error neg" role="alert" style={{ padding: '8px 14px', fontSize: '12px' }}>{uploadError}</div>}
      {loadError && <div className="deal-docs-error neg" style={{ padding: '8px 14px', fontSize: '12px' }}>
        Documents could not be loaded ({loadError}).
      </div>}
      {!loadError && docs === null && <div className="empty">Loading documents</div>}
      {docs && docs.length === 0 && <div className="empty">No documents uploaded for this deal.</div>}
      {docs && docs.length > 0 && (
        <div className="deal-docs-list">
          {docs.map((d) => (
            <div key={d.id} className="deal-doc" style={{ display: 'flex', gap: '8px', padding: '6px 14px', fontSize: '12px' }}>
              <span>{d.filename ?? <span className="dim">name unavailable</span>}</span>
              <span className="spacer" />
              <span className="num dim">{d.pageCount} page{d.pageCount === 1 ? '' : 's'}</span>
              <span className="num dim2">{sizeText(d.byteSize)}</span>
              {d.textLayer === 'absent' && (
                <span className="chip warn" title="No page has a text layer. Nothing was OCR'd, so there is no text to extract.">
                  no text layer
                </span>
              )}
              {onOpenReview && d.textLayer !== 'absent' && (
                <button
                  className="btn ghost"
                  style={{ height: '22px', fontSize: '11.5px' }}
                  onClick={() => onOpenReview(d)}
                  aria-label={`Extract and review ${d.filename ?? 'document'}`}
                >
                  Review
                </button>
              )}
            </div>
          ))}
        </div>
      )}
    </Panel>
  );
}
