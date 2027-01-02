import React, { useMemo, useState } from 'react';
import { Seg, Sparkline } from '../ui/components';
import { money, pct, mult, num, NA } from '../lib/format';
import { DEAL_STAGES } from '../lib/sampleDeals';
import { propertyTypes } from '../lib/propertyTypes';
import { DEFAULT_COVENANTS } from '../lib/validation';
import { irrQualification, IrrMark, IRR_FOOTNOTE } from './irrQualification';
import { screenDeal, verdictRank, VERDICT, BUY_BOX_FOOTNOTE } from '../lib/buyBoxView';
import { describeUnmeasured } from '../lib/materialInputs';

// The covenant itself, read from the one place that states it. It was written
// here as a literal 1.25 beside the sizer's own DEFAULT_DEBT_SIZING.minDSCR, so
// a firm that moved its coverage floor would have kept a pipeline column
// colouring rows against the old one.
const MIN_DSCR = DEFAULT_COVENANTS.minDSCR;
const DSCR_WATCHLIST = MIN_DSCR + 0.05;

const SAVED_VIEWS = [
  { key: 'all',     label: 'All active',      test: (d) => d.stage !== 'Closed' },
  { key: 'ic',      label: 'IC Thursday',     test: (d) => d.stage === 'IC Thursday' },
  { key: 'groundup',label: 'Texas ground-up', test: (d) => d.constructionType === 'groundUp' && /TX$/.test(d.location) },
  // A WATCHLIST threshold, deliberately above the covenant: this view exists to
  // surface deals approaching the limit, not deals already through it. Written
  // as covenant-plus-cushion so it cannot drift away from the covenant it
  // watches. It is NOT itself a firm default, and there is no entry for it in
  // FIRM_DEFAULTS.
  { key: 'dscr',    label: 'DSCR at risk',    test: (d, m) => (m.operating.minStabilizedDSCR ?? 9) < DSCR_WATCHLIST },
  // Deals a buy box APPLIES to, not deals that pass one. Filtering to `pass`
  // would be an empty view on most pipelines — a pass needs every criterion
  // measured, and at the top of a funnel almost nothing is. The verdict is the
  // Box column's job; this view's job is to drop the asset classes no box was
  // written for, so the column beside them means something.
  { key: 'box',     label: 'Buy box',         test: (d, m, r) => Boolean(r.box) },
  { key: 'every',   label: 'Everything',      test: () => true },
];

const COLUMNS = [
  { key: 'name',   label: 'Deal',    align: 'l' },
  { key: 'type',   label: 'Type',    align: 'l' },
  { key: 'market', label: 'Market',  align: 'l' },
  { key: 'stage',  label: 'Stage',   align: 'l' },
  { key: 'tdc',    label: 'TDC',     align: 'r' },
  { key: 'equity', label: 'Equity',  align: 'r' },
  { key: 'irr',    label: 'IRR',     align: 'r' },
  { key: 'em',     label: 'EM',      align: 'r' },
  { key: 'yoc',    label: 'YoC',     align: 'r' },
  { key: 'spread', label: 'Sprd',    align: 'r' },
  { key: 'dscr',   label: 'DSCR',    align: 'r' },
  // Sorted on the verdict's rank rather than its name, so the order is
  // In box → Review → Incomplete → Outside rather than alphabetical.
  { key: 'boxRank', label: 'Box',    align: 'l' },
  { key: 'shape',  label: 'Shape',   align: 'l' },
];

const stageTone = (s) =>
  s === 'Closed' ? 'pos' : s === 'IC Thursday' ? 'acc' : s === 'Under LOI' ? '' : '';

export default function Pipeline({ deals, onOpen, onExport, onImportDeal = null }) {
  const [view, setView] = useState('all');
  const [sort, setSort] = useState({ key: 'irr', dir: -1 });
  const [query, setQuery] = useState('');
  // The deal whose buy box criteria are expanded, or null. One at a time: the
  // point of the detail is to read it, and every row open is the table again.
  const [openBox, setOpenBox] = useState(null);

  const rows = useMemo(() => deals.map((deal) => {
    const m = deal.metrics.model;
    const box = screenDeal(deal);
    return {
      deal,
      model: m,
      name: deal.name,
      type: propertyTypes[deal.propertyType]?.name ?? deal.propertyType,
      market: deal.location,
      stage: deal.stage ?? 'Screening',
      tdc: m.budget.totalProjectCost,
      equity: m.returns.peakEquity,
      irr: m.returns.leveredIRR,
      em: m.returns.equityMultiple,
      yoc: m.operating.yieldOnCost,
      spread: m.operating.developmentSpreadBps,
      dscr: m.operating.minStabilizedDSCR,
      // One rate that solves the equation, or the rate. finance.js records the
      // difference; nothing on this screen read it, so an indicative IRR sorted
      // and coloured exactly like a settled one.
      irrQ: irrQualification(m.returns.irrDiagnostics, 'levered'),
      // `null` for a property type no box covers — see buyBoxView.js. The
      // screen is struck on the DEAL, not on the model: a buy box is a question
      // about the building and the lease, and it has an answer before anything
      // has been underwritten.
      box,
      boxRank: verdictRank(box),
      shape: m.annual.map((y) => y.cashFlow),
    };
  }), [deals]);

  const activeView = SAVED_VIEWS.find((v) => v.key === view) ?? SAVED_VIEWS[0];
  const filtered = rows
    .filter((r) => activeView.test(r.deal, r.model, r))
    .filter((r) => !query || `${r.name} ${r.market} ${r.owner ?? ''}`.toLowerCase().includes(query.toLowerCase()));

  const sorted = [...filtered].sort((a, b) => {
    const x = a[sort.key];
    const y = b[sort.key];
    if (typeof x === 'string') return x.localeCompare(y) * sort.dir;
    const ax = x ?? -Infinity;
    const by = y ?? -Infinity;
    return (ax - by) * sort.dir;
  });

  // Portfolio roll-up over what is on screen, so the header always describes
  // the rows beneath it rather than a hidden superset.
  //
  // Both figures are struck over the rows that can actually be measured, and
  // the header says how many that was whenever it is not all of them. The
  // previous form weighted `(r.irr ?? 0)`, which put a deal whose IRR the
  // engine could NOT solve into the average at exactly 0% — one unmodelled deal
  // beside one good one reported a 3.4% portfolio return against the good
  // deal's 22.1%, and the number looked like a measurement. `(r.equity || 0)`
  // did the same to the capital line, printing "Equity deployed $0" for a
  // portfolio whose equity was never modelled: a zero claim sitting beside a
  // cell that admits it cannot compute the IRR.
  //
  // Excluding those rows silently would be its own claim, so it is stated.
  const equityRows = sorted.filter((r) => Number.isFinite(r.equity));
  const totalEquity = equityRows.length
    ? equityRows.reduce((s, r) => s + r.equity, 0)
    : null;
  // A weighted mean needs BOTH a weight and a value; a row missing either is
  // not a small contribution, it is no contribution.
  const irrRows = sorted.filter((r) => Number.isFinite(r.irr) && Number.isFinite(r.equity) && r.equity > 0);
  const irrWeight = irrRows.reduce((s, r) => s + r.equity, 0);
  const weightedIRR = irrWeight > 0
    ? irrRows.reduce((s, r) => s + r.irr * r.equity, 0) / irrWeight
    : null;
  const irrCoverage = irrRows.length < sorted.length
    ? `${irrRows.length} of ${sorted.length}`
    : null;
  const equityCoverage = equityRows.length < sorted.length
    ? `${equityRows.length} of ${sorted.length}`
    : null;
  const byStage = DEAL_STAGES.map((s) => ({ s, n: sorted.filter((r) => r.stage === s).length }));

  const toggleSort = (key) =>
    setSort((cur) => (cur.key === key ? { key, dir: -cur.dir } : { key, dir: -1 }));

  return (
    <div className="rows">
      {/* Portfolio line — small type, no oversized KPI tiles. On a phone this
          wrapped into a run-on where the gap between a label and its own value
          matched the gap between one pair and the next, so "WEIGHTED IRR 13.5%
          DEALS 8" read as one four-part phrase (rule 6). `.portfolio` stacks
          the pairs below 620px instead. */}
      <div className="portfolio">
        <Stat k="Equity deployed" v={money(totalEquity)} note={equityCoverage} />
        <Stat k="Weighted IRR" v={pct(weightedIRR)} note={irrCoverage} />
        <Stat k="Deals" v={String(sorted.length)} />
        <div className="stat bystage">
          <span className="lbl">By stage</span>
          {byStage.map(({ s, n }) => (
            <span key={s} className="stage-n">
              {s} <span className="num">{n}</span>
            </span>
          ))}
        </div>
      </div>

      {/* Saved views are one choice out of six, which is what a segmented
          control is for and what every other single-choice in this product
          already uses — Form/Grid, Annual/Monthly, the market radius. Six
          loose pills with an `on` state said the same thing in a weaker way:
          nothing in the shape told you they were exclusive, and the selected
          one differed from the rest only by colour. The filter box alongside
          moves off the compact tier onto the standard one so the row shares a
          single control height (rule 9). */}
      <div className="row gap">
        <Seg
          options={SAVED_VIEWS.map((v) => ({ value: v.key, label: v.label }))}
          value={view}
          onChange={setView}
        />
        <span className="spacer" />
        <input
          className="inp"
          style={{ width: '190px' }}
          aria-label="Filter deals"
          placeholder="Filter deals…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      </div>

      <div className="panel table-card">
        <table className="grid wide">
          <thead>
            <tr>
              {COLUMNS.map((c) => (
                <th
                  key={c.key}
                  className={c.align === 'r' ? 'r' : ''}
                  style={{ cursor: 'pointer' }}
                  onClick={() => toggleSort(c.key)}
                >
                  {c.label}
                  {sort.key === c.key && <span className="acc"> {sort.dir < 0 ? '↓' : '↑'}</span>}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {sorted.map((r) => [(
              <tr key={r.deal.id} style={{ cursor: 'pointer' }} onClick={() => onOpen(r.deal)}>
                <td className="name">
                  {r.name}
                  <span className="sub">{r.deal.program} · {r.deal.owner}</span>
                </td>
                <td className="dim">{r.type}</td>
                <td className="dim">{r.market}</td>
                <td><span className={`chip ${stageTone(r.stage)}`}>{r.stage}</span></td>
                <td className="r num">{money(r.tdc)}</td>
                <td className="r num">{money(r.equity)}</td>
                <td className="r num" style={{ fontWeight: 500 }}>
                  {pct(r.irr)}<IrrMark qualification={r.irrQ} />
                </td>
                <td className="r num">{mult(r.em)}</td>
                <td className="r num">{pct(r.yoc, 2)}</td>
                <td className={`r num ${r.spread < 0 ? 'neg' : ''}`}>
                  {r.spread === null ? NA : num(r.spread)}
                </td>
                <td className={`r num ${r.dscr !== null && r.dscr < MIN_DSCR ? 'neg' : ''}`}>
                  {mult(r.dscr)}
                </td>
                <td>
                  {r.box ? (
                    <button
                      type="button"
                      className={`chip ${VERDICT[r.box.verdict].tone}`}
                      aria-expanded={openBox === r.deal.id}
                      title={`${r.box.boxName} — click for the criteria`}
                      // The row opens the deal. Reading why a deal is outside
                      // the box must not navigate away from the list you are
                      // reading it against.
                      onClick={(e) => {
                        e.stopPropagation();
                        setOpenBox((cur) => (cur === r.deal.id ? null : r.deal.id));
                      }}
                    >
                      {VERDICT[r.box.verdict].label}
                    </button>
                  ) : (
                    // No box covers this property type. An absence, not a
                    // verdict: grading a car wash on bay count and restaurant
                    // share would put red in a column that never applied to it.
                    <span className="dim2" title="No buy box for this property type">{NA}</span>
                  )}
                </td>
                <td><Sparkline values={r.shape} /></td>
              </tr>
            ), openBox === r.deal.id && r.box ? (
              <tr key={`${r.deal.id}-box`}>
                <td colSpan={COLUMNS.length} style={{ background: 'var(--surface-2)' }}>
                  <BuyBoxDetail screen={r.box} />
                </td>
              </tr>
            ) : null])}
            {!sorted.length && (
              <tr><td colSpan={COLUMNS.length}><div className="empty">No deals match this view.</div></td></tr>
            )}
          </tbody>
        </table>
      </div>

      {/* Footnotes are prose and take the prose measure: at 1440 these ran to
          1,352px, about 200 characters a line. */}
      {sorted.some((r) => r.irrQ) && (
        <div className="dim2 footnote">{IRR_FOOTNOTE}</div>
      )}
      {sorted.some((r) => r.box) && (
        <div className="dim2 footnote">{BUY_BOX_FOOTNOTE}</div>
      )}

      <div style={{ display: 'flex', alignItems: 'center', gap: '12px', fontSize: '11px', color: 'var(--text-4)', flexWrap: 'wrap' }}>
        <span>{sorted.length} of {deals.length} deals</span>
        <span className="prov">Market weights: default prior — not yet fitted to realised outcomes</span>
        <span className="spacer" />
        <button className="btn ghost sm" onClick={onExport}>
          Export ledger
        </button>
        {/*
          P6's other half. Export lives on the Deal Model, with the deal it
          writes; import lives here, where deals arrive. An imported deal never
          replaces one already in the pipeline — see importDeal() — so this
          control cannot destroy somebody's open underwriting.
        */}
        {onImportDeal && (
          <label className="btn ghost sm">
            Import deal
            <input
              type="file"
              accept=".json,application/json"
              aria-label="Import a deal file"
              style={{ display: 'none' }}
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = '';
                if (file) onImportDeal(file);
              }}
            />
          </label>
        )}
      </div>
    </div>
  );
}

/**
 * Why a deal sits where it sits in the box.
 *
 * Failures first, then what was never measured, then what passed. That order is
 * the point: a verdict without the criterion that produced it is a score, and a
 * score is the thing a buy box exists to replace. The measured value sits
 * beside the threshold on every line, so "Outside" is always readable as a
 * distance rather than a judgement.
 */
const STATUS_ORDER = { fail: 0, unknown: 1, pass: 2, reported: 3 };
const STATUS_MARK = {
  fail: { glyph: '\u00d7', cls: 'neg', hint: 'missed' },
  unknown: { glyph: '?', cls: 'dim2', hint: 'not measured' },
  pass: { glyph: '\u2713', cls: 'pos', hint: 'met' },
  reported: { glyph: '\u00b7', cls: 'dim2', hint: 'reported, not tested' },
};

export function BuyBoxDetail({ screen }) {
  const rows = [...screen.results]
    .sort((a, b) => (STATUS_ORDER[a.status] - STATUS_ORDER[b.status])
      // Within a status, a hard criterion before a soft one: the rules that end
      // the conversation are the ones to read first.
      || ((a.severity === 'hard' ? 0 : 1) - (b.severity === 'hard' ? 0 : 1)));

  const byKey = new Map(screen.results.map((r) => [r.key, r]));
  const missingLabels = screen.missing.map((k) => byKey.get(k)?.label ?? k);

  return (
    <div style={{ padding: '2px 0 6px' }}>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: '14px', marginBottom: '9px' }}>
        <span className="lbl">{screen.boxName}</span>
        <span style={{ fontSize: '11px', color: 'var(--text-3)' }}>
          <span className="pos">{screen.passed} met</span>
          {' \u00b7 '}
          <span className={screen.failed ? 'neg' : ''}>{screen.failed} missed</span>
          {' \u00b7 '}
          <span>{screen.unknown} unmeasured</span>
        </span>
      </div>

      {rows.map((r) => {
        const mark = STATUS_MARK[r.status] ?? STATUS_MARK.unknown;
        return (
          <div
            key={r.key}
            style={{ display: 'flex', alignItems: 'baseline', gap: '10px', padding: '2.5px 0', fontSize: '11.5px' }}
            title={r.note || undefined}
          >
            <span className={mark.cls} style={{ width: '12px', flex: 'none' }}>{mark.glyph}</span>
            <span style={{ width: '210px', flex: 'none', color: 'var(--text-2)' }}>
              {r.label}
              {/* Soft is a conversation, hard is a no. Unmarked would let a
                  28%-restaurant centre read like one outside the price range. */}
              {r.severity === 'soft' && r.status === 'fail' && (
                <span className="dim2" style={{ fontSize: '10px' }}> soft</span>
              )}
            </span>
            <span className="num" style={{ width: '135px', flex: 'none' }}>{r.display ?? NA}</span>
            <span className="dim2">{r.threshold || mark.hint}</span>
          </div>
        );
      })}

      {missingLabels.length > 0 && (
        <div style={{ marginTop: '9px', fontSize: '11px', color: 'var(--text-3)' }}>
          <span className="lbl">To finish the screen</span>{' '}
          {missingLabels.join(', ')}
        </div>
      )}

      {/*
        MATERIAL INPUTS, which are not criteria and are not graded.
        The box tests size, price, vintage and occupancy and consults revenue
        for none of them, so a missing revenue does not move this verdict — but
        it does stop the engine returning a yield, a DSCR or an IRR, and a
        reader looking at a row of n/a needs to know which of the two layers
        withheld them. `describeUnmeasured` existed and had no reader at all.
      */}
      {(screen.unmeasured ?? []).length > 0 && (
        <div style={{ marginTop: '9px', fontSize: '11px', color: 'var(--text-3)' }}>
          <span className="lbl">Returns withheld</span>{' '}
          {describeUnmeasured(screen.unmeasured)}
          <span className="dim2">
            {' '}— the box does not test this, so the grade above stands; the model will not
            price the deal until it is entered.
          </span>
        </div>
      )}

      {/*
        THE PRECEDENCE, SPELT OUT. An unmeasured criterion now outranks a hard
        failure, so a deal that is BOTH grades "Incomplete" — and the hard
        failure would otherwise be visible only as one marked row among twelve.
        Both facts are true and a reader needs both: one says the deal has not
        taken the test, the other says it would have failed it.
      */}
      {screen.verdict === 'incomplete' && (screen.hardFailures ?? []).length > 0 && (
        <div style={{ marginTop: '6px', fontSize: '11px' }}>
          <span className="lbl neg">Also outside the box</span>{' '}
          <span style={{ color: 'var(--text-3)' }}>
            {screen.hardFailures.map((r) => r.label).join(', ')}
          </span>
          <span className="dim2">
            {' '}— graded Incomplete because something material is unmeasured, not because
            this is a near miss.
          </span>
        </div>
      )}

      {screen.notes.map((n) => (
        <div key={n} className="prov" style={{ marginTop: '8px', fontSize: '10.5px' }}>{n}</div>
      ))}
    </div>
  );
}

// `note` states the coverage of a roll-up that could not include every row on
// screen. Without it the header reads as a portfolio figure when it is a figure
// over part of the portfolio, and the reader has no way to tell which.
function Stat({ k, v, note }) {
  return (
    <div className="stat">
      <span className="lbl">{k}</span>
      <span className="num">{v}</span>
      {note ? <span className="lbl cover">({note})</span> : null}
    </div>
  );
}
