import React, { useMemo, useState } from 'react';
import { Panel } from '../ui/components';
import {
  EVIDENCE, REVIEW, BUCKET, BUCKET_LABEL, LOAN_STATE, OHIO_PILOT,
  MISSING_LABEL, UNCONFIRMED_LABEL,
  watchlistRows, sortByMaturity, filterRows, bucketCounts, parseDay,
} from '../lib/watchlist';
import {
  SEVERITY, csvTemplate, parseWatchlistCsv, mergeImport, toWatchlistCsv,
} from '../lib/watchlistCsv';
import { downloadText, readTextFile, DOWNLOAD_UNSUPPORTED } from '../lib/fileIo';

/**
 * The loan maturity watchlist.
 *
 * Three columns that must never become one: CURRENT MATURITY (what the loan
 * says), EVIDENCE (what stands behind it) and REVIEW (where the researcher has
 * got to). A single "status" chip reading "Due in 8 months" would be the same
 * badge whether it came off a recorded mortgage or a guess, and the point of
 * this screen is that those look different.
 *
 * The screen renders research. It shows no grade, no verdict and no score, and
 * nothing here touches a deal's underwriting.
 */

const EVIDENCE_LABEL = {
  [EVIDENCE.DOCUMENTED]: 'Documented',
  [EVIDENCE.UNCONFIRMED]: UNCONFIRMED_LABEL,
  [EVIDENCE.NONE]: 'No source',
};

const REVIEW_LABEL = {
  [REVIEW.NEW]: 'New',
  [REVIEW.REVIEWING]: 'Reviewing',
  [REVIEW.PASSED]: 'Passed',
  [REVIEW.PURSUING]: 'Pursuing',
};

const BUCKET_ORDER = [
  BUCKET.MATURED, BUCKET.DUE_6M, BUCKET.DUE_6_18M, BUCKET.BEYOND_18M, BUCKET.MISSING,
];

const EMPTY_LOAN = {
  address: '', state: '', county: '', parcelId: '', unitCount: '', ownerOfRecord: '',
  dealId: '', lender: '', originationDate: '', maturityDate: '',
  balance: '', balanceDate: '', recordedDocumentNumber: '',
  sourceLink: '', documentReference: '', dateChecked: '',
};

/** Today as a calendar day, for the default as-of. */
function todayISO() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** What to say when the browser would not take the file. */
function downloadMessage(reason) {
  if (reason === DOWNLOAD_UNSUPPORTED) {
    return 'This browser will not accept a download. Copy the rows out of the table instead.';
  }
  return 'The download was refused by the browser. Check that downloads are allowed for this site.';
}

export default function LoanWatchlist({
  properties = [],
  onChange = () => {},
  deals = [],
  asOf: asOfProp,
  notice = null,
}) {
  const [asOf, setAsOf] = useState(asOfProp ?? todayISO());
  const [filters, setFilters] = useState({
    states: [], counties: [], minUnits: null, maxUnits: null,
    buckets: [], evidence: [], includeInactive: false,
  });
  const [preset, setPreset] = useState(null);
  const [form, setForm] = useState(null);
  const [importText, setImportText] = useState('');
  const [report, setReport] = useState(null);
  // A failed read or download is NOT an import report: it says nothing about
  // rows. Kept apart so "could not read the file" never renders as "0 rows
  // imported, no problems found", which is what a user saw before.
  const [fileError, setFileError] = useState(null);

  const effectiveAsOf = parseDay(asOf) ?? todayISO();

  const rows = useMemo(
    () => watchlistRows(properties, { asOf: effectiveAsOf }),
    [properties, effectiveAsOf],
  );
  const visible = useMemo(
    () => sortByMaturity(filterRows(rows, filters)),
    [rows, filters],
  );
  const counts = useMemo(() => bucketCounts(rows.filter((r) => r.active)), [rows]);

  const states = useMemo(
    () => [...new Set(properties.map((p) => p.state).filter(Boolean))].sort(),
    [properties],
  );
  const counties = useMemo(
    () => [...new Set(properties.map((p) => p.county).filter(Boolean))].sort(),
    [properties],
  );

  function applyPreset() {
    if (preset === 'ohio') {
      setPreset(null);
      setFilters({ states: [], counties: [], minUnits: null, maxUnits: null, buckets: [], evidence: [], includeInactive: false });
      return;
    }
    setPreset('ohio');
    setFilters({
      states: [...OHIO_PILOT.states],
      counties: [],
      minUnits: OHIO_PILOT.minUnits,
      maxUnits: OHIO_PILOT.maxUnits,
      buckets: [...OHIO_PILOT.buckets],
      evidence: [...OHIO_PILOT.evidence],
      includeInactive: false,
    });
  }

  function toggle(key, value) {
    setPreset(null);
    setFilters((f) => ({
      ...f,
      [key]: f[key].includes(value) ? f[key].filter((v) => v !== value) : [...f[key], value],
    }));
  }

  function runImport(textBody) {
    const parsed = parseWatchlistCsv(textBody);
    const merged = mergeImport(properties, parsed.properties);
    onChange(merged.properties);
    setReport({
      issues: parsed.issues,
      conflicts: merged.conflicts,
      added: merged.added,
      updated: merged.updated,
    });
    setFileError(null);
    setImportText('');
  }

  async function onFile(e) {
    const input = e.target;
    const file = input.files?.[0];
    if (!file) return;
    // Cleared before the read, not after, so picking the SAME file again still
    // fires a change event. Left set, a corrected re-pick of the same filename
    // does nothing and looks like the importer ignoring the user.
    input.value = '';
    setFileError(null);
    try {
      runImport(await readTextFile(file));
    } catch (err) {
      setReport(null);
      setFileError(`${file.name || 'That file'} could not be read: ${err.message}`);
    }
  }

  function offer(filename, body) {
    const { ok, reason } = downloadText(filename, body);
    setFileError(ok ? null : downloadMessage(reason));
  }

  function addRecord() {
    const f = form;
    const property = {
      address: f.address.trim(),
      state: f.state.trim().toUpperCase(),
      county: f.county.trim(),
      parcelId: f.parcelId.trim(),
      unitCount: /^\d+$/.test(f.unitCount.trim()) ? Number(f.unitCount.trim()) : null,
      ownerOfRecord: f.ownerOfRecord.trim(),
      dealId: f.dealId ? f.dealId : null,
      loans: [{
        lender: f.lender.trim(),
        originationDate: parseDay(f.originationDate),
        maturityDate: parseDay(f.maturityDate),
        balance: /^\d+(\.\d+)?$/.test(f.balance.trim()) ? Number(f.balance.trim()) : null,
        balanceDate: parseDay(f.balanceDate),
        recordedDocumentNumber: f.recordedDocumentNumber.trim(),
        evidence: {
          sourceLink: f.sourceLink.trim(),
          documentReference: f.documentReference.trim(),
          dateChecked: parseDay(f.dateChecked),
        },
        reviewStatus: REVIEW.NEW,
        history: [],
        conflictingDates: [],
      }],
    };
    const merged = mergeImport(properties, [property]);
    onChange(merged.properties);
    setReport({ issues: [], conflicts: merged.conflicts, added: merged.added, updated: merged.updated });
    setForm(null);
  }

  function setReview(row, value) {
    onChange(properties.map((p) => (p.id !== row.propertyId ? p : {
      ...p,
      loans: p.loans.map((l) => (l.id !== row.loanId ? l : { ...l, reviewStatus: value })),
    })));
  }

  const formValid = form
    && Boolean(form.lender.trim())
    && Boolean(form.address.trim() || form.parcelId.trim());

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '14px', height: '100%' }}>
      <Panel
        title="Loan maturity watchlist"
        right={(
          <span className="row gap">
            <label className="lbl" htmlFor="wl-asof">As of</label>
            <input
              className="inp"
              id="wl-asof"
              type="date"
              value={asOf}
              onChange={(e) => setAsOf(e.target.value)}
            />
            <button type="button" className="btn" onClick={() => setForm({ ...EMPTY_LOAN })}>Add record</button>
            <button type="button" className="btn" onClick={() => offer('watchlist-template.csv', csvTemplate())}>
              Download template
            </button>
            <button
              type="button"
              className="btn"
              disabled={!properties.length}
              onClick={() => offer('loan-watchlist.csv', toWatchlistCsv(properties))}
            >
              Export CSV
            </button>
          </span>
        )}
      >
        <p className="note">
          A maturing loan is a reason to look at a property. It is not evidence that
          anyone wants to sell, and nothing here scores seller intent. Maturity dates
          are only ever as good as the document behind them — see the Evidence column.
        </p>
        {notice && <p className="warn">{notice}</p>}
      </Panel>

      <Panel title="Filters">
        {/* Five captioned groups instead of four unlabelled rows of pills and
            a stack of full-width inputs. Every control here filters the table
            below; what it filters BY is now written above it. */}
        <div className="stack">
          <div className="fgroup">
            <span className="lbl">Preset</span>
            <div className="row gap">
              <button
                type="button"
                className={`btn ${preset === 'ohio' ? 'on' : ''}`}
                onClick={applyPreset}
                aria-pressed={preset === 'ohio'}
                title={OHIO_PILOT.label}
              >
                {OHIO_PILOT.label}
              </button>
            </div>
          </div>

          <div className="fgroup">
            <span className="lbl">Maturity window</span>
            <div className="row gap">
              {BUCKET_ORDER.map((b) => (
                <button
                  key={b}
                  type="button"
                  className={`btn ${filters.buckets.includes(b) ? 'on' : ''}`}
                  aria-pressed={filters.buckets.includes(b)}
                  onClick={() => toggle('buckets', b)}
                >
                  {BUCKET_LABEL[b]} ({counts[b]})
                </button>
              ))}
            </div>
          </div>

          <div className="fgroup">
            <span className="lbl">Evidence</span>
            <div className="row gap">
              {[EVIDENCE.DOCUMENTED, EVIDENCE.UNCONFIRMED, EVIDENCE.NONE].map((e) => (
                <button
                  key={e}
                  type="button"
                  className={`btn ${filters.evidence.includes(e) ? 'on' : ''}`}
                  aria-pressed={filters.evidence.includes(e)}
                  onClick={() => toggle('evidence', e)}
                >
                  {EVIDENCE_LABEL[e]}
                </button>
              ))}
            </div>
          </div>

          <div className="fgroup">
            <span className="lbl">Location &amp; size</span>
            <div className="row gap">
              <span className="field">
                <label htmlFor="wl-state">State</label>
                <select
                  className="inp"
                  id="wl-state"
                  value={filters.states[0] ?? ''}
                  onChange={(e) => { setPreset(null); setFilters((f) => ({ ...f, states: e.target.value ? [e.target.value] : [] })); }}
                >
                  <option value="">Any</option>
                  {states.map((s) => <option key={s} value={s}>{s}</option>)}
                </select>
              </span>

              <span className="field wide">
                <label htmlFor="wl-county">County</label>
                <select
                  className="inp"
                  id="wl-county"
                  value={filters.counties[0] ?? ''}
                  onChange={(e) => { setPreset(null); setFilters((f) => ({ ...f, counties: e.target.value ? [e.target.value] : [] })); }}
                >
                  <option value="">Any</option>
                  {counties.map((c) => <option key={c} value={c}>{c}</option>)}
                </select>
              </span>

              {/* One caption over both boxes. The second input had no label at
                  all — a screen reader announced an unnamed number field and a
                  sighted user read "max" from a placeholder that disappears the
                  moment anything is typed into it. */}
              <span className="field">
                <label htmlFor="wl-min">Units</label>
                <span className="pair">
                  <input
                    className="inp"
                    id="wl-min"
                    type="number"
                    min="0"
                    placeholder="min"
                    aria-label="Minimum units"
                    value={filters.minUnits ?? ''}
                    onChange={(e) => { setPreset(null); setFilters((f) => ({ ...f, minUnits: e.target.value === '' ? null : Number(e.target.value) })); }}
                  />
                  <span className="to">to</span>
                  <input
                    className="inp"
                    id="wl-max"
                    type="number"
                    min="0"
                    placeholder="max"
                    aria-label="Maximum units"
                    value={filters.maxUnits ?? ''}
                    onChange={(e) => { setPreset(null); setFilters((f) => ({ ...f, maxUnits: e.target.value === '' ? null : Number(e.target.value) })); }}
                  />
                </span>
              </span>
            </div>
          </div>

          <div className="fgroup">
            <span className="lbl">Include</span>
            <label className="check">
              <input
                type="checkbox"
                checked={filters.includeInactive}
                onChange={(e) => setFilters((f) => ({ ...f, includeInactive: e.target.checked }))}
              />
              Released and replaced loans
            </label>
          </div>
        </div>
      </Panel>

      <Panel title={`${visible.length} of ${rows.length} loans`} flush>
        {/* Nine columns of addresses, lenders and dates. Below about 780px
            they did not fit and there was nothing to scroll: the table was
            762px wide inside a 316px panel on a phone, so Lender onwards was
            simply unreachable. It scrolls sideways in its own box now, the
            way the pipeline does. */}
        <div className="table-scroll">
        <table className="grid wide">
          <thead>
            <tr>
              <th>Property</th>
              <th>Parcel</th>
              <th className="r">Units</th>
              <th>Lender</th>
              <th>Current maturity</th>
              <th>Window</th>
              <th>Evidence</th>
              <th>Review</th>
              <th>Source checked</th>
            </tr>
          </thead>
          <tbody>
            {visible.map((row) => (
              <tr key={`${row.propertyId}:${row.loanId}`} className={row.active ? '' : 'dim'}>
                <td>
                  {row.property.address || '—'}
                  {row.property.state ? <span className="dim2"> · {row.property.state}</span> : null}
                  {row.property.county ? <span className="dim2"> · {row.property.county}</span> : null}
                  {row.dealId ? <span className="chip">deal {row.dealId}</span> : null}
                </td>
                <td>{row.property.parcelId || '—'}</td>
                <td className="r num">
                  {Number.isFinite(row.property.unitCount) ? row.property.unitCount : '—'}
                </td>
                <td>{row.loan.lender || '—'}</td>

                {/* 1. What the loan says. "Missing" is a reading, not a blank. */}
                <td className="num">
                  {row.maturityDate ?? MISSING_LABEL}
                  {row.extended && row.priorMaturityDate && (
                    <span className="dim2" title="A documented extension moved this date">
                      {' '}(was {row.priorMaturityDate})
                    </span>
                  )}
                  {row.conflictingDates.length > 1 && (
                    <span className="dim2" title="Documents disagree">
                      {' '}· also {row.conflictingDates.filter((d) => d !== row.maturityDate).join(', ')}
                    </span>
                  )}
                </td>

                <td>
                  {BUCKET_LABEL[row.bucket]}
                  {!row.active && (
                    <span className="chip">
                      {row.loanState === LOAN_STATE.RELEASED ? 'Released' : 'Replaced'}
                    </span>
                  )}
                </td>

                {/* 2. What stands behind it. Never merged with the date. */}
                <td title={row.evidenceReasons.join('; ')}>
                  {EVIDENCE_LABEL[row.evidenceStatus]}
                </td>

                {/* 3. Where the researcher has got to. Theirs alone. */}
                <td>
                  <select
                    className="inp"
                    aria-label={`Review status for ${row.property.address || row.property.parcelId}`}
                    value={row.reviewStatus}
                    onChange={(e) => setReview(row, e.target.value)}
                  >
                    {Object.values(REVIEW).map((r) => (
                      <option key={r} value={r}>{REVIEW_LABEL[r]}</option>
                    ))}
                  </select>
                </td>

                <td className="num">
                  {row.dateChecked ?? '—'}
                  {row.loan.evidence?.sourceLink ? (
                    <a href={row.loan.evidence.sourceLink} target="_blank" rel="noreferrer noopener"> source</a>
                  ) : null}
                  {row.loan.evidence?.documentReference
                    ? <span className="dim2"> {row.loan.evidence.documentReference}</span>
                    : null}
                </td>
              </tr>
            ))}
            {!visible.length && (
              <tr>
                <td colSpan={9} className="dim">
                  {rows.length
                    ? 'No loans match these filters.'
                    : 'Nothing on the watchlist yet. Add a record, or import a CSV.'}
                </td>
              </tr>
            )}
          </tbody>
        </table>
        </div>
      </Panel>

      {form && (
        <Panel title="Add a record">
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '10px' }}>
            {[
              ['address', 'Property address'],
              ['state', 'State'],
              ['county', 'County'],
              ['parcelId', 'Parcel ID'],
              ['unitCount', 'Unit count'],
              ['ownerOfRecord', 'Owner of record'],
              ['lender', 'Lender'],
              ['originationDate', 'Origination date (YYYY-MM-DD)'],
              ['maturityDate', 'Maturity date (YYYY-MM-DD)'],
              ['balance', 'Balance'],
              ['balanceDate', 'Balance date (YYYY-MM-DD)'],
              ['recordedDocumentNumber', 'Recorded document number'],
              ['sourceLink', 'Source link'],
              ['documentReference', 'Document reference'],
              ['dateChecked', 'Date checked (YYYY-MM-DD)'],
            ].map(([key, label]) => (
              <label key={key} className="field">
                <span className="lbl">{label}</span>
                <input
                  className="inp"
                  aria-label={label}
                  value={form[key]}
                  onChange={(e) => setForm((f) => ({ ...f, [key]: e.target.value }))}
                />
              </label>
            ))}
            <label className="field">
              <span className="lbl">Link to a deal (optional)</span>
              <select
                className="inp"
                aria-label="Link to a deal (optional)"
                value={form.dealId}
                onChange={(e) => setForm((f) => ({ ...f, dealId: e.target.value }))}
              >
                <option value="">Off-market lead — no deal</option>
                {deals.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
              </select>
            </label>
          </div>
          <p className="note">
            A maturity date left blank stays <strong>{MISSING_LABEL}</strong>. It is never
            estimated from the origination date and a typical term.
          </p>
          <div className="row gap">
            <button type="button" className="btn primary" disabled={!formValid} onClick={addRecord}>Add to watchlist</button>
            <button type="button" className="btn" onClick={() => setForm(null)}>Cancel</button>
            {!formValid && <span className="dim2">A lender and either an address or a parcel ID are required.</span>}
          </div>
        </Panel>
      )}

      <Panel title="Import CSV">
        <div className="stack">
        <div className="row gap">
          <input className="inp" type="file" accept=".csv,text/csv" aria-label="Import a watchlist CSV" onChange={onFile} />
        </div>
        <label className="field">
          <span className="lbl">…or paste rows</span>
          <textarea
            className="inp"
            aria-label="Paste watchlist CSV"
            rows={4}
            value={importText}
            onChange={(e) => setImportText(e.target.value)}
          />
        </label>
        <div className="row gap">
          <button type="button" className="btn" disabled={!importText.trim()} onClick={() => runImport(importText)}>
            Import pasted rows
          </button>
        </div>

        {fileError && <p className="warn">{fileError}</p>}

        {report && (
          <div className="note">
            <p>
              Added {report.added.properties} properties, {report.added.loans} loans
              and {report.added.events} history events; updated {report.updated}.
            </p>
            {report.conflicts.length > 0 && (
              <>
                <p className="warn">
                  {report.conflicts.length} loans already on file disagree with the import.
                  The stored date was kept and both dates are shown; nothing was overwritten.
                </p>
                <ul>
                  {report.conflicts.map((c) => <li key={c.loanKey}>{c.reason}</li>)}
                </ul>
              </>
            )}
            {report.issues.length > 0 && (
              <>
                <p className="warn">{report.issues.length} rows need attention:</p>
                <ul>
                  {report.issues.map((i, n) => (
                    <li key={`${i.row}:${n}`}>
                      Row {i.row}: {i.reason}
                      {i.severity === SEVERITY.WARNING ? ' (imported)' : ' (not imported)'}
                    </li>
                  ))}
                </ul>
              </>
            )}
            {!report.issues.length && !report.conflicts.length && <p>No problems found.</p>}
          </div>
        )}
        </div>
      </Panel>
    </div>
  );
}
