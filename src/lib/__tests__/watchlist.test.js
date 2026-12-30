import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  EVIDENCE, REVIEW, LOAN_STATE, EVENT, BUCKET, OHIO_PILOT,
  MISSING_LABEL,
  parseDay, addMonths,
  currentMaturity, evidenceState, loanState,
  maturityBucket, monthsToMaturity,
  watchlistRows, sortByMaturity, filterRows, bucketCounts,
  loanKey, propertyKey,
} from '../watchlist.js';

/**
 * A fixed as-of day for every window test. The 6- and 18-month marks from here
 * are 2027-06-24 and 2028-06-24, and the tests below sit on both of them and on
 * the day either side.
 */
const AS_OF = '2026-12-24';
const SIX = '2027-06-24';
const EIGHTEEN = '2028-06-24';

const source = { sourceLink: 'https://recorder.example.gov/doc/123', dateChecked: '2026-12-20' };

/** A synthetic loan with sourced evidence. No real property, lender or owner. */
const loan = (over = {}) => ({
  id: 'L1',
  lender: 'Example Bank NA',
  originationDate: '2019-03-14',
  maturityDate: SIX,
  recordedDocumentNumber: 'DOC-0001',
  evidence: { ...source },
  history: [],
  ...over,
});

const property = (over = {}) => ({
  id: 'P1',
  address: '100 Synthetic Ave',
  state: 'OH',
  county: 'Franklin',
  parcelId: '010-000100-00',
  unitCount: 48,
  ownerOfRecord: 'Synthetic Holdings LLC',
  loans: [loan()],
  ...over,
});

describe('the module stays out of underwriting', () => {
  it('imports nothing from the engine, the buy box or any deal store', () => {
    // A watchlist entry is a lead. It has no grade and it changes no verdict,
    // and the cheapest way to guarantee that is for this module to be unable
    // to reach the code that produces them.
    const src = fs.readFileSync(path.join(process.cwd(), 'src/lib/watchlist.js'), 'utf8');
    // Every import line, not a prose scan: the word "finance" appears legitimately
    // inside REFINANCE, and a substring check over the whole file would fail on
    // its own vocabulary while proving nothing about what it can reach.
    const importLines = src.split('\n').filter((l) => /^\s*(import|export)\s.*\sfrom\s/.test(l));
    expect(importLines).toEqual([]);
    expect([...src.matchAll(/\brequire\s*\(/g)]).toEqual([]);
  });
});

describe('parseDay', () => {
  it('accepts an ISO calendar day', () => {
    expect(parseDay('2027-06-24')).toBe('2027-06-24');
    expect(parseDay('  2027-06-24  ')).toBe('2027-06-24');
  });

  it('rejects a day that does not exist rather than rolling it forward', () => {
    // new Date('2027-02-30') silently becomes 2 March. A maturity date that
    // moves when you parse it is worse than one that is refused.
    expect(parseDay('2027-02-30')).toBeNull();
    expect(parseDay('2027-13-01')).toBeNull();
    expect(parseDay('2027-00-10')).toBeNull();
  });

  it('rejects anything that is not a plain day string', () => {
    for (const v of ['06/24/2027', '2027-6-4', '', null, undefined, 20270624, new Date()]) {
      expect(parseDay(v)).toBeNull();
    }
  });

  it('accepts 29 February in a leap year and refuses it otherwise', () => {
    expect(parseDay('2028-02-29')).toBe('2028-02-29');
    expect(parseDay('2027-02-29')).toBeNull();
  });
});

describe('addMonths', () => {
  it('counts calendar months', () => {
    expect(addMonths(AS_OF, 6)).toBe(SIX);
    expect(addMonths(AS_OF, 18)).toBe(EIGHTEEN);
  });

  it('clamps to the end of a shorter month', () => {
    // Six calendar months from 31 August is 28 February, not 3 March.
    expect(addMonths('2026-08-31', 6)).toBe('2027-02-28');
    expect(addMonths('2027-08-31', 6)).toBe('2028-02-29');   // leap year
    expect(addMonths('2026-01-31', 1)).toBe('2026-02-28');
  });

  it('crosses a year boundary', () => {
    expect(addMonths('2026-12-31', 1)).toBe('2027-01-31');
    expect(addMonths('2026-03-15', -6)).toBe('2025-09-15');
  });

  it('refuses a bad day or a fractional month', () => {
    expect(addMonths('nope', 6)).toBeNull();
    expect(addMonths(AS_OF, 1.5)).toBeNull();
  });
});

describe('maturityBucket — the window ends and the days outside them', () => {
  const at = (d) => maturityBucket(loan({ maturityDate: d }), AS_OF);

  it('includes the 6-month mark in the 6–18 window', () => {
    expect(at(SIX)).toBe(BUCKET.DUE_6_18M);
  });

  it('puts the day before the 6-month mark in due-within-6-months', () => {
    expect(at('2027-06-23')).toBe(BUCKET.DUE_6M);
  });

  it('includes the 18-month mark in the 6–18 window', () => {
    expect(at(EIGHTEEN)).toBe(BUCKET.DUE_6_18M);
  });

  it('puts the day after the 18-month mark beyond 18 months', () => {
    expect(at('2028-06-25')).toBe(BUCKET.BEYOND_18M);
  });

  it('treats the as-of day itself as due, not matured', () => {
    expect(at(AS_OF)).toBe(BUCKET.DUE_6M);
    expect(at('2026-12-23')).toBe(BUCKET.MATURED);
  });

  it('buckets a missing date as missing and never as matured', () => {
    expect(maturityBucket(loan({ maturityDate: null }), AS_OF)).toBe(BUCKET.MISSING);
    expect(maturityBucket(loan({ maturityDate: '' }), AS_OF)).toBe(BUCKET.MISSING);
    expect(maturityBucket(loan({ maturityDate: 'unknown' }), AS_OF)).toBe(BUCKET.MISSING);
  });

  it('partitions the line exactly once', () => {
    // Every day in a four-year span lands in exactly one bucket, so no date can
    // fall through the boundaries or be counted twice.
    const seen = new Set();
    for (let m = -12; m <= 36; m += 1) {
      for (const offset of [-1, 0, 1]) {
        const base = addMonths(AS_OF, m);
        const d = offset === 0 ? base : addMonths(base, 0);
        const day = offset === 0 ? d : shiftDay(d, offset);
        if (!day) continue;
        const b = maturityBucket(loan({ maturityDate: day }), AS_OF);
        expect(Object.values(BUCKET)).toContain(b);
        expect(b).not.toBe(BUCKET.MISSING);
        seen.add(b);
      }
    }
    expect(seen).toEqual(new Set([
      BUCKET.MATURED, BUCKET.DUE_6M, BUCKET.DUE_6_18M, BUCKET.BEYOND_18M,
    ]));
  });

  it('is missing, not bucketed, when there is no as-of date', () => {
    expect(maturityBucket(loan(), null)).toBe(BUCKET.MISSING);
  });
});

/** One day either side of an ISO day, by UTC arithmetic, for the sweep above. */
function shiftDay(day, delta) {
  const [y, m, d] = day.split('-').map(Number);
  const t = Date.UTC(y, m - 1, d) + (delta * 86400000);
  const dt = new Date(t);
  const p = (n) => String(n).padStart(2, '0');
  return `${dt.getUTCFullYear()}-${p(dt.getUTCMonth() + 1)}-${p(dt.getUTCDate())}`;
}

describe('maturity is never inferred', () => {
  it('leaves a loan with an origination date and no maturity as missing', () => {
    // A 2019 origination is not a 2029 maturity, however common a ten-year
    // term is. The deliberate absence of an estimator is the feature.
    const old = loan({ originationDate: '2019-03-14', maturityDate: null });
    expect(currentMaturity(old).date).toBeNull();
    expect(maturityBucket(old, AS_OF)).toBe(BUCKET.MISSING);
  });

  it('exports no function that would estimate one', () => {
    const src = fs.readFileSync(path.join(process.cwd(), 'src/lib/watchlist.js'), 'utf8');
    expect(src).not.toMatch(/export\s+(function|const)\s+\w*(estimat|infer|assume|typicalTerm|impliedMaturity)/i);
  });
});

describe('currentMaturity and documented extensions', () => {
  it('moves the current date on a sourced extension without erasing the prior one', () => {
    const extended = loan({
      maturityDate: '2027-03-01',
      history: [{
        type: EVENT.EXTENSION,
        recordedDate: '2026-11-02',
        newMaturityDate: '2029-03-01',
        sourceLink: 'https://recorder.example.gov/doc/456',
      }],
    });
    const m = currentMaturity(extended);
    expect(m.date).toBe('2029-03-01');
    expect(m.priorMaturityDate).toBe('2027-03-01');
    expect(m.extended).toBe(true);
    // The event itself is still on the record.
    expect(extended.history).toHaveLength(1);
  });

  it('applies the latest of several sourced extensions and keeps the one before it', () => {
    const twice = loan({
      maturityDate: '2026-01-01',
      history: [
        { type: EVENT.EXTENSION, recordedDate: '2024-01-01', newMaturityDate: '2027-01-01', documentReference: 'Vol 1 p 1' },
        { type: EVENT.EXTENSION, recordedDate: '2025-06-01', newMaturityDate: '2028-01-01', documentReference: 'Vol 2 p 2' },
      ],
    });
    const m = currentMaturity(twice);
    expect(m.date).toBe('2028-01-01');
    expect(m.priorMaturityDate).toBe('2027-01-01');
  });

  it('does NOT move the date for an unsourced extension', () => {
    const hearsay = loan({
      maturityDate: '2027-03-01',
      history: [{ type: EVENT.EXTENSION, recordedDate: '2026-11-02', newMaturityDate: '2029-03-01' }],
    });
    const m = currentMaturity(hearsay);
    expect(m.date).toBe('2027-03-01');
    expect(m.extended).toBe(false);
    expect(m.unsourcedExtensions).toBe(1);
  });

  it('downgrades the evidence when an unsourced extension is on file', () => {
    const hearsay = loan({
      history: [{ type: EVENT.EXTENSION, recordedDate: '2026-11-02', newMaturityDate: '2029-03-01' }],
    });
    const e = evidenceState(hearsay);
    expect(e.status).toBe(EVIDENCE.UNCONFIRMED);
    expect(e.reasons.join(' ')).toMatch(/not sourced/i);
  });

  it('ignores a modification that states no new maturity', () => {
    const m = currentMaturity(loan({
      maturityDate: SIX,
      history: [{ type: EVENT.MODIFICATION, recordedDate: '2026-01-01', sourceLink: 'x', note: 'rate change' }],
    }));
    expect(m.date).toBe(SIX);
    expect(m.extended).toBe(false);
  });
});

describe('evidenceState', () => {
  it('cannot reach documented without a source reference', () => {
    // The rule the brief states outright: a record without source evidence
    // can't be marked documented. There is no setter to bypass — the status is
    // derived, so asserting it is not possible.
    const bare = loan({ evidence: {} });
    expect(evidenceState(bare).status).toBe(EVIDENCE.NONE);

    const claimed = loan({ evidence: {}, evidenceStatus: EVIDENCE.DOCUMENTED });
    expect(evidenceState(claimed).status).toBe(EVIDENCE.NONE);
  });

  it('accepts either a source link or a document reference', () => {
    expect(evidenceState(loan({ evidence: { sourceLink: 'https://x' } })).status)
      .toBe(EVIDENCE.DOCUMENTED);
    expect(evidenceState(loan({ evidence: { documentReference: 'OR Bk 1234 Pg 56' } })).status)
      .toBe(EVIDENCE.DOCUMENTED);
  });

  it('treats whitespace as no source at all', () => {
    expect(evidenceState(loan({ evidence: { sourceLink: '   ', documentReference: '' } })).status)
      .toBe(EVIDENCE.NONE);
  });

  it('is unconfirmed when documents disagree, and keeps both dates', () => {
    const conflicted = loan({ conflictingDates: ['2027-06-24', '2028-01-15'] });
    const e = evidenceState(conflicted);
    expect(e.status).toBe(EVIDENCE.UNCONFIRMED);
    expect(e.conflictingDates).toEqual(['2027-06-24', '2028-01-15']);
    expect(e.reasons.join(' ')).toMatch(/disagree/i);
    // And the loan still has a current date — the conflict qualifies it, it
    // does not delete it.
    expect(currentMaturity(conflicted).date).toBe(SIX);
  });

  it('is unconfirmed when the property match or the source is in doubt', () => {
    expect(evidenceState(loan({ propertyMatch: 'uncertain' })).status).toBe(EVIDENCE.UNCONFIRMED);
    expect(evidenceState(loan({ sourceCertainty: 'uncertain' })).status).toBe(EVIDENCE.UNCONFIRMED);
  });

  it('carries the date the source was checked', () => {
    expect(evidenceState(loan()).dateChecked).toBe('2026-12-20');
    expect(evidenceState(loan({ evidence: { sourceLink: 'x' } })).dateChecked).toBeNull();
  });
});

describe('loanState', () => {
  it('drops a sourced release off the active list but keeps the history', () => {
    const released = loan({
      history: [{ type: EVENT.RELEASE, recordedDate: '2026-09-01', documentReference: 'REL-99' }],
    });
    const s = loanState(released);
    expect(s.state).toBe(LOAN_STATE.RELEASED);
    expect(s.active).toBe(false);
    expect(released.history).toHaveLength(1);
  });

  it('treats a sourced refinance as replaced', () => {
    const refinanced = loan({
      history: [{ type: EVENT.REFINANCE, recordedDate: '2026-09-01', sourceLink: 'https://x' }],
    });
    expect(loanState(refinanced).state).toBe(LOAN_STATE.REPLACED);
    expect(loanState(refinanced).active).toBe(false);
  });

  it('keeps a loan active when the release is NOT sourced', () => {
    // The one failure mode that loses a lead silently: a row that has gone
    // cannot be reviewed, so an unsourced claim must not remove it.
    const rumour = loan({ history: [{ type: EVENT.RELEASE, recordedDate: '2026-09-01' }] });
    expect(loanState(rumour).active).toBe(true);
  });

  it('leaves an assignment active — the lender changed, not the loan', () => {
    const assigned = loan({
      history: [{ type: EVENT.ASSIGNMENT, recordedDate: '2025-01-01', sourceLink: 'https://x' }],
    });
    expect(loanState(assigned).state).toBe(LOAN_STATE.ACTIVE);
    expect(loanState(assigned).active).toBe(true);
  });
});

describe('watchlistRows', () => {
  it('keeps the three statuses on separate fields', () => {
    const [row] = watchlistRows([property()], { asOf: AS_OF });
    expect(row.maturityDate).toBe(SIX);
    expect(row.evidenceStatus).toBe(EVIDENCE.DOCUMENTED);
    expect(row.reviewStatus).toBe(REVIEW.NEW);
    // No combined field that would let a surface render one badge for three
    // different questions.
    expect(Object.keys(row)).not.toContain('status');
    expect(Object.keys(row)).not.toContain('score');
  });

  it('never derives a review status', () => {
    const [row] = watchlistRows([property({
      loans: [loan({ reviewStatus: REVIEW.PASSED, maturityDate: '2026-01-01' })],
    })], { asOf: AS_OF });
    // Matured, unconfirmed, whatever — the researcher said passed, it stays passed.
    expect(row.bucket).toBe(BUCKET.MATURED);
    expect(row.reviewStatus).toBe(REVIEW.PASSED);
  });

  it('emits a row per loan, so two loans on one parcel are two rows', () => {
    const twoLoans = property({
      loans: [
        loan({ id: 'senior', lender: 'Example Bank NA', recordedDocumentNumber: 'DOC-1', maturityDate: '2027-07-01' }),
        loan({ id: 'supplemental', lender: 'Second Lender LLC', recordedDocumentNumber: 'DOC-2', maturityDate: '2029-01-01' }),
      ],
    });
    const rows = watchlistRows([twoLoans], { asOf: AS_OF });
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.loanId)).toEqual(['senior', 'supplemental']);
    // Same parcel, same property object, different buckets.
    expect(new Set(rows.map((r) => r.property.parcelId)).size).toBe(1);
    expect(rows.map((r) => r.bucket)).toEqual([BUCKET.DUE_6_18M, BUCKET.BEYOND_18M]);
  });

  it('allows an off-market lead with no deal attached', () => {
    const [row] = watchlistRows([property()], { asOf: AS_OF });
    expect(row.dealId).toBeNull();
    const [linked] = watchlistRows([property({ dealId: 42 })], { asOf: AS_OF });
    expect(linked.dealId).toBe(42);
  });

  it('returns nothing for a property with no loans', () => {
    expect(watchlistRows([property({ loans: [] })], { asOf: AS_OF })).toEqual([]);
    expect(watchlistRows([{ id: 'P9' }], { asOf: AS_OF })).toEqual([]);
  });
});

describe('sortByMaturity', () => {
  it('puts the soonest first and the undated last', () => {
    const rows = watchlistRows([
      property({ id: 'A', parcelId: 'A', loans: [loan({ id: 'a', maturityDate: '2028-01-01', recordedDocumentNumber: 'A1' })] }),
      property({ id: 'B', parcelId: 'B', loans: [loan({ id: 'b', maturityDate: null, recordedDocumentNumber: 'B1' })] }),
      property({ id: 'C', parcelId: 'C', loans: [loan({ id: 'c', maturityDate: '2027-02-01', recordedDocumentNumber: 'C1' })] }),
    ], { asOf: AS_OF });
    expect(sortByMaturity(rows).map((r) => r.loanId)).toEqual(['c', 'a', 'b']);
  });

  it('does not mutate its input', () => {
    const rows = watchlistRows([property()], { asOf: AS_OF });
    const before = rows.map((r) => r.loanId);
    sortByMaturity(rows);
    expect(rows.map((r) => r.loanId)).toEqual(before);
  });

  it('sorts a matured loan ahead of a future one', () => {
    const rows = watchlistRows([
      property({ id: 'A', parcelId: 'A', loans: [loan({ id: 'future', maturityDate: '2027-01-01', recordedDocumentNumber: 'A1' })] }),
      property({ id: 'B', parcelId: 'B', loans: [loan({ id: 'past', maturityDate: '2024-01-01', recordedDocumentNumber: 'B1' })] }),
    ], { asOf: AS_OF });
    expect(sortByMaturity(rows)[0].loanId).toBe('past');
  });
});

describe('filterRows', () => {
  const portfolio = [
    property({ id: 'oh-small', parcelId: 'p1', state: 'OH', county: 'Franklin', unitCount: 12,
      loans: [loan({ id: 'l1', recordedDocumentNumber: 'D1', maturityDate: '2027-09-01' })] }),
    property({ id: 'oh-big', parcelId: 'p2', state: 'OH', county: 'Cuyahoga', unitCount: 420,
      loans: [loan({ id: 'l2', recordedDocumentNumber: 'D2', maturityDate: '2027-09-01' })] }),
    property({ id: 'ky', parcelId: 'p3', state: 'KY', county: 'Jefferson', unitCount: 60,
      loans: [loan({ id: 'l3', recordedDocumentNumber: 'D3', maturityDate: '2027-09-01' })] }),
    property({ id: 'oh-unsized', parcelId: 'p4', state: 'OH', county: 'Franklin', unitCount: null,
      loans: [loan({ id: 'l4', recordedDocumentNumber: 'D4', maturityDate: '2027-09-01' })] }),
    property({ id: 'oh-unconfirmed', parcelId: 'p5', state: 'OH', county: 'Franklin', unitCount: 50,
      loans: [loan({ id: 'l5', recordedDocumentNumber: 'D5', maturityDate: '2027-09-01', propertyMatch: 'uncertain' })] }),
  ];
  const rows = watchlistRows(portfolio, { asOf: AS_OF });

  it('filters by state and county, ignoring case', () => {
    expect(filterRows(rows, { states: ['oh'] }).map((r) => r.loanId))
      .toEqual(['l1', 'l2', 'l4', 'l5']);
    expect(filterRows(rows, { counties: ['FRANKLIN'] }).map((r) => r.loanId))
      .toEqual(['l1', 'l4', 'l5']);
  });

  it('excludes a property with no unit count from a unit filter rather than calling it zero', () => {
    // No state filter here, so Kentucky's 60-unit property qualifies too.
    const out = filterRows(rows, { minUnits: 4, maxUnits: 300 }).map((r) => r.loanId);
    expect(out).toEqual(['l1', 'l3', 'l5']);
    expect(out).not.toContain('l4');     // unknown units, not zero units
    expect(out).not.toContain('l2');     // 420 units
  });

  it('keeps an unsized property when no unit filter is applied', () => {
    expect(filterRows(rows, { states: ['OH'] }).map((r) => r.loanId)).toContain('l4');
  });

  it('hides inactive loans unless asked', () => {
    const withRelease = watchlistRows([property({
      loans: [loan({ history: [{ type: EVENT.RELEASE, recordedDate: '2026-01-01', sourceLink: 'x' }] })],
    })], { asOf: AS_OF });
    expect(filterRows(withRelease, {})).toHaveLength(0);
    expect(filterRows(withRelease, { includeInactive: true })).toHaveLength(1);
  });

  it('applies the Ohio pilot preset', () => {
    const out = filterRows(rows, OHIO_PILOT).map((r) => r.loanId);
    // l1 (12 units, documented, 9 months out) qualifies. l2 is 420 units, l3 is
    // Kentucky, l4 has no unit count, l5 is unconfirmed.
    expect(out).toEqual(['l1']);
  });

  it('counts buckets over whatever rows it is given', () => {
    expect(bucketCounts(rows)[BUCKET.DUE_6_18M]).toBe(5);
    expect(bucketCounts([])[BUCKET.MISSING]).toBe(0);
  });
});

describe('monthsToMaturity', () => {
  it('counts whole months and nothing when the date is missing', () => {
    expect(monthsToMaturity(loan({ maturityDate: SIX }), AS_OF)).toBe(6);
    expect(monthsToMaturity(loan({ maturityDate: EIGHTEEN }), AS_OF)).toBe(18);
    expect(monthsToMaturity(loan({ maturityDate: '2027-06-23' }), AS_OF)).toBe(5);
    expect(monthsToMaturity(loan({ maturityDate: null }), AS_OF)).toBeNull();
    expect(monthsToMaturity(loan(), null)).toBeNull();
  });
});

describe('natural keys', () => {
  it('keys a loan on its recorded document number where there is one', () => {
    expect(loanKey(property(), loan({ recordedDocumentNumber: ' DOC-7 ' })))
      .toBe(loanKey(property(), loan({ recordedDocumentNumber: 'doc-7' })));
  });

  it('falls back to parcel, lender and origination date together', () => {
    const a = loan({ recordedDocumentNumber: null });
    const b = loan({ recordedDocumentNumber: '' });
    expect(loanKey(property(), a)).toBe(loanKey(property(), b));
    // Two loans on one parcel from different lenders are different loans.
    expect(loanKey(property(), a))
      .not.toBe(loanKey(property(), loan({ recordedDocumentNumber: null, lender: 'Other' })));
  });

  it('keys a property on its parcel, else its address and state', () => {
    expect(propertyKey(property())).toMatch(/^parcel:/);
    expect(propertyKey(property({ parcelId: null }))).toBe('addr:100 synthetic ave|oh');
  });

  it('does not confuse two parcels that share an address', () => {
    expect(propertyKey(property({ parcelId: 'X' }))).not.toBe(propertyKey(property({ parcelId: 'Y' })));
  });
});

describe('the labels a surface must use', () => {
  it('names the missing case', () => {
    expect(MISSING_LABEL).toBe('Missing');
  });
});
