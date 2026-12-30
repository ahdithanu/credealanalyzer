/**
 * Loan maturity watchlist: a research signal, not a seller-intent score.
 *
 * A maturing loan is a reason to look at a property. It is NOT evidence that
 * anyone wants to sell, and nothing in this module produces a score, a ranking
 * or a likelihood. The three things a researcher actually needs to keep apart
 * are kept apart here and never collapsed into one badge:
 *
 *   1. the current maturity date, or that there isn't one  (a fact about the loan)
 *   2. what the evidence for it is                         (a fact about the sourcing)
 *   3. where the researcher has got to with it             (a fact about the researcher)
 *
 * Collapsing those is the whole failure mode. "Due in 8 months" reads as
 * knowledge whether it came off a recorded mortgage or out of a guess, and a
 * watchlist that cannot tell the two apart is a list of guesses with dates on.
 *
 * DELIBERATELY ABSENT: any function that estimates a maturity from an
 * origination date and a typical term. A 2019 origination is not a 2029
 * maturity, however common a ten-year term is, and a tool that fills the gap
 * that way produces a watchlist that is mostly its own assumptions. A loan with
 * no documented maturity is MISSING and stays missing until somebody sources
 * one. See `maturityState`.
 *
 * This module imports nothing from the underwriting engine and must not: a
 * watchlist entry is a lead, it has no grade, and it changes no deal's verdict.
 * `watchlist.test.js` asserts the absence of those imports.
 */

/**
 * What the evidence behind a maturity date amounts to.
 *
 * DOCUMENTED is a claim about provenance, not about confidence: it means a
 * source was recorded and nothing contradicts it. It cannot be reached by
 * asserting it — `evidenceState` derives it, and a record with no source
 * reference of any kind can never hold it.
 */
export const EVIDENCE = {
  /** No source link and no document reference. Nothing stands behind the date. */
  NONE: 'none',
  /** Sourced, but the source or the property match is in doubt, or documents disagree. */
  UNCONFIRMED: 'unconfirmed',
  /** Sourced, matched, and nothing contradicts it. */
  DOCUMENTED: 'documented',
};

/**
 * Where the researcher has got to. Entirely the user's own, never derived:
 * nothing in this module moves a review status, because a tool that advances
 * your review state on your behalf has made a judgement you did not make.
 */
export const REVIEW = {
  NEW: 'new',
  REVIEWING: 'reviewing',
  PASSED: 'passed',
  PURSUING: 'pursuing',
};

/** Whether the loan is still live, by documented evidence only. */
export const LOAN_STATE = {
  ACTIVE: 'active',
  /** Paid off and released, by a sourced release. Stays in history, leaves the list. */
  RELEASED: 'released',
  /** Refinanced away: superseded by a different loan. Same treatment as released. */
  REPLACED: 'replaced',
};

/** Events a loan's history can record. Each one is sourced or it is not recorded. */
export const EVENT = {
  ORIGINATION: 'origination',
  EXTENSION: 'extension',
  MODIFICATION: 'modification',
  REFINANCE: 'refinance',
  RELEASE: 'release',
  ASSIGNMENT: 'assignment',
};

/** Which maturity window a loan falls in, relative to the as-of date. */
export const BUCKET = {
  MATURED: 'matured',
  DUE_6M: 'due-6m',
  DUE_6_18M: 'due-6-18m',
  BEYOND_18M: 'beyond-18m',
  MISSING: 'missing',
};

export const BUCKET_LABEL = {
  [BUCKET.MATURED]: 'Matured',
  [BUCKET.DUE_6M]: 'Due within 6 months',
  [BUCKET.DUE_6_18M]: '6–18 months',
  [BUCKET.BEYOND_18M]: 'Over 18 months',
  [BUCKET.MISSING]: 'Missing',
};

/** What the UI shows where a maturity date would be. */
export const MISSING_LABEL = 'Missing';
export const UNCONFIRMED_LABEL = 'Unconfirmed';

// ─── dates ───────────────────────────────────────────────────────────────────

/**
 * Dates here are plain ISO calendar days, 'YYYY-MM-DD', and are compared as
 * STRINGS or as day counts — never as Date instances.
 *
 * A maturity date is a calendar fact with no time of day. Parsing '2027-06-24'
 * with `new Date()` yields midnight UTC, which in any timezone west of
 * Greenwich is the 23rd locally, so a window boundary tested that way is a day
 * out for most of the United States — and the Ohio pilot's whole definition is
 * two boundaries. Lexicographic comparison of zero-padded ISO days is exact,
 * timezone-free, and is what every comparison below uses.
 */
const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** A valid calendar day, or null. Rejects 2027-02-30 rather than rolling it forward. */
export function parseDay(value) {
  if (typeof value !== 'string') return null;
  const m = ISO_DAY.exec(value.trim());
  if (!m) return null;
  const [, y, mo, d] = m.map(Number);
  if (mo < 1 || mo > 12) return null;
  if (d < 1 || d > daysInMonth(y, mo)) return null;
  return value.trim();
}

function daysInMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

const pad = (n) => String(n).padStart(2, '0');

/**
 * Add calendar months, clamping to the end of the target month.
 *
 * "Six calendar months" from 31 August is 28 February, not 3 March. Day
 * arithmetic (adding 180 days) would also drift against a calendar month by up
 * to three days depending on which months are spanned, and the pilot window is
 * defined in months, so months is what is counted.
 */
export function addMonths(day, months) {
  const iso = parseDay(day);
  if (iso === null || !Number.isInteger(months)) return null;
  const [y, mo, d] = iso.split('-').map(Number);
  const total = (y * 12) + (mo - 1) + months;
  const ny = Math.floor(total / 12);
  const nmo = (total % 12) + 1;
  return `${ny}-${pad(nmo)}-${pad(Math.min(d, daysInMonth(ny, nmo)))}`;
}

// ─── the three axes ──────────────────────────────────────────────────────────

const sourced = (e) => Boolean(e) && (
  Boolean(String(e.sourceLink ?? '').trim()) || Boolean(String(e.documentReference ?? '').trim())
);

/** History events that moved the maturity date, newest effective date last. */
function maturityEvents(loan) {
  return (loan.history || [])
    .filter((e) => e && (e.type === EVENT.EXTENSION || e.type === EVENT.MODIFICATION))
    .filter((e) => parseDay(e.newMaturityDate) !== null)
    .sort((a, b) => String(a.recordedDate ?? '').localeCompare(String(b.recordedDate ?? '')));
}

/**
 * The maturity date as it now stands, and where it came from.
 *
 * A DOCUMENTED extension moves the current date; the date it replaced is
 * returned as `priorMaturityDate` and the event stays in history, because the
 * fact that a loan was extended is itself the signal — a borrower who extended
 * once is in a different position from one who never needed to, and overwriting
 * the original date destroys exactly that.
 *
 * An UNSOURCED extension does not move the date. It cannot: taking an unsourced
 * claim as the current maturity is the same error as inferring one from a
 * typical term, arriving by a different route.
 *
 * @returns {{date:string|null, priorMaturityDate:string|null, extended:boolean,
 *            unsourcedExtensions:number}}
 */
export function currentMaturity(loan = {}) {
  const original = parseDay(loan.maturityDate);
  const events = maturityEvents(loan);
  const applied = events.filter(sourced);
  const unsourcedExtensions = events.length - applied.length;

  if (!applied.length) {
    return { date: original, priorMaturityDate: null, extended: false, unsourcedExtensions };
  }
  const latest = applied[applied.length - 1];
  const prior = applied.length > 1
    ? parseDay(applied[applied.length - 2].newMaturityDate)
    : original;
  return {
    date: parseDay(latest.newMaturityDate),
    priorMaturityDate: prior,
    extended: true,
    unsourcedExtensions,
  };
}

/**
 * What stands behind this loan's maturity date.
 *
 * DOCUMENTED requires a source reference AND no conflict AND a property match
 * nobody has flagged. Everything else that is sourced is UNCONFIRMED, and a
 * record with no source at all is NONE — which is a different thing from
 * unconfirmed and is shown differently, because "nobody has looked" and
 * "somebody looked and it did not agree" call for different next actions.
 *
 * `conflictingDates` is the explicit case the brief names: two documents giving
 * two maturities. The loan keeps both and is never silently resolved to one.
 */
export function evidenceState(loan = {}) {
  const hasSource = sourced(loan.evidence);
  if (!hasSource) {
    return { status: EVIDENCE.NONE, reasons: ['No source link or document reference'] };
  }

  const reasons = [];
  if (loan.propertyMatch === 'uncertain') reasons.push('Property match uncertain');
  if (loan.sourceCertainty === 'uncertain') reasons.push('Source uncertain');
  const conflicts = (loan.conflictingDates || []).map(parseDay).filter(Boolean);
  if (conflicts.length) {
    reasons.push(`Documents disagree: ${conflicts.join(', ')}`);
  }
  if (currentMaturity(loan).unsourcedExtensions > 0) {
    reasons.push('An extension on file is not sourced and was not applied');
  }

  return {
    status: reasons.length ? EVIDENCE.UNCONFIRMED : EVIDENCE.DOCUMENTED,
    reasons,
    conflictingDates: conflicts,
    dateChecked: parseDay(loan.evidence?.dateChecked),
  };
}

/**
 * Whether a loan is still on the active list.
 *
 * A release or a refinance takes a loan off the list only when it is SOURCED.
 * An unsourced claim that a loan was paid off would otherwise remove the entry
 * — which is the one failure mode that loses a lead silently, since a row that
 * has gone cannot be reviewed.
 */
export function loanState(loan = {}) {
  const history = loan.history || [];
  const release = history.find((e) => e && e.type === EVENT.RELEASE && sourced(e));
  if (release) return { state: LOAN_STATE.RELEASED, active: false, event: release };
  const refi = history.find((e) => e && e.type === EVENT.REFINANCE && sourced(e));
  if (refi) return { state: LOAN_STATE.REPLACED, active: false, event: refi };
  return { state: LOAN_STATE.ACTIVE, active: true, event: null };
}

/**
 * Which window the loan's current maturity falls in.
 *
 * The boundaries partition the line exactly once, with the 6- and 18-month
 * marks INCLUSIVE in the pilot window as the brief specifies:
 *
 *   matured      d <  asOf
 *   due-6m       asOf <= d <  asOf+6m
 *   due-6-18m    asOf+6m <= d <= asOf+18m
 *   beyond-18m   d >  asOf+18m
 *
 * A date equal to the as-of day is DUE, not matured: "matured" is strictly
 * before the as-of date.
 */
export function maturityBucket(loan = {}, asOf) {
  const today = parseDay(asOf);
  const { date } = currentMaturity(loan);
  if (date === null) return BUCKET.MISSING;
  if (today === null) return BUCKET.MISSING;

  const sixMonths = addMonths(today, 6);
  const eighteenMonths = addMonths(today, 18);

  if (date < today) return BUCKET.MATURED;
  if (date < sixMonths) return BUCKET.DUE_6M;
  if (date <= eighteenMonths) return BUCKET.DUE_6_18M;
  return BUCKET.BEYOND_18M;
}

/** Whole months between the as-of date and the maturity, or null. For display only. */
export function monthsToMaturity(loan = {}, asOf) {
  const today = parseDay(asOf);
  const { date } = currentMaturity(loan);
  if (today === null || date === null) return null;
  const [ay, am, ad] = today.split('-').map(Number);
  const [by, bm, bd] = date.split('-').map(Number);
  return ((by * 12) + bm) - ((ay * 12) + am) - (bd < ad ? 1 : 0);
}

// ─── rows ────────────────────────────────────────────────────────────────────

/**
 * One row per loan, carrying its property.
 *
 * A property can have several loans — a senior and a supplemental on the same
 * parcel is ordinary — so the row, not the property, is the unit of the list.
 */
export function watchlistRows(properties = [], { asOf } = {}) {
  const rows = [];
  for (const property of properties) {
    for (const loan of property.loans || []) {
      const maturity = currentMaturity(loan);
      const evidence = evidenceState(loan);
      const state = loanState(loan);
      rows.push({
        propertyId: property.id,
        loanId: loan.id,
        property,
        loan,
        /** The optional link to an underwritten deal. Null for an off-market lead. */
        dealId: property.dealId ?? null,
        maturityDate: maturity.date,
        priorMaturityDate: maturity.priorMaturityDate,
        extended: maturity.extended,
        bucket: maturityBucket(loan, asOf),
        monthsOut: monthsToMaturity(loan, asOf),
        evidenceStatus: evidence.status,
        evidenceReasons: evidence.reasons,
        conflictingDates: evidence.conflictingDates ?? [],
        dateChecked: evidence.dateChecked ?? null,
        /** The researcher's own, carried through untouched. */
        reviewStatus: loan.reviewStatus ?? REVIEW.NEW,
        loanState: state.state,
        active: state.active,
      });
    }
  }
  return rows;
}

/**
 * Soonest maturity first.
 *
 * Rows with no date sort LAST rather than first. An ISO string sort would put
 * null wherever the comparator happens to drop it, and a list whose top row is
 * an unknown is a list that opens on its least actionable entry.
 */
export function sortByMaturity(rows = []) {
  return [...rows].sort((a, b) => {
    if (a.maturityDate === null && b.maturityDate === null) {
      return String(a.propertyId).localeCompare(String(b.propertyId));
    }
    if (a.maturityDate === null) return 1;
    if (b.maturityDate === null) return -1;
    if (a.maturityDate !== b.maturityDate) return a.maturityDate < b.maturityDate ? -1 : 1;
    return String(a.loanId).localeCompare(String(b.loanId));
  });
}

const norm = (s) => String(s ?? '').trim().toLowerCase();

/**
 * Narrow the list.
 *
 * `includeInactive` defaults false: a released loan stays in history and leaves
 * the active list, which is the brief's rule. It is a filter rather than a
 * deletion, so the history remains reachable by asking for it.
 */
export function filterRows(rows = [], f = {}) {
  return rows.filter((r) => {
    if (!f.includeInactive && !r.active) return false;
    if (f.states?.length && !f.states.map(norm).includes(norm(r.property.state))) return false;
    if (f.counties?.length && !f.counties.map(norm).includes(norm(r.property.county))) return false;

    const units = r.property.unitCount;
    // A property with no unit count is not zero units. It is excluded by a
    // unit filter rather than counted as below the minimum, because treating
    // unknown as zero drops every unsized lead out of a 4-unit floor silently.
    if (Number.isFinite(f.minUnits) || Number.isFinite(f.maxUnits)) {
      if (!Number.isFinite(units)) return false;
      if (Number.isFinite(f.minUnits) && units < f.minUnits) return false;
      if (Number.isFinite(f.maxUnits) && units > f.maxUnits) return false;
    }

    if (f.buckets?.length && !f.buckets.includes(r.bucket)) return false;
    if (f.evidence?.length && !f.evidence.includes(r.evidenceStatus)) return false;
    if (f.review?.length && !f.review.includes(r.reviewStatus)) return false;
    return true;
  });
}

/**
 * The Ohio pilot: 4–300 units, documented maturities 6–18 calendar months out.
 *
 * `evidence: [DOCUMENTED]` is the part that makes this a pilot rather than a
 * list — an unconfirmed date 9 months out is not a documented maturity 9 months
 * out, and the preset exists to describe the second.
 */
export const OHIO_PILOT = Object.freeze({
  label: 'Ohio pilot · 4–300 units · documented 6–18 months',
  states: ['OH'],
  minUnits: 4,
  maxUnits: 300,
  buckets: [BUCKET.DUE_6_18M],
  evidence: [EVIDENCE.DOCUMENTED],
});

/** Counts per bucket over the rows given, for the filter chips. */
export function bucketCounts(rows = []) {
  const out = Object.fromEntries(Object.values(BUCKET).map((b) => [b, 0]));
  for (const r of rows) out[r.bucket] += 1;
  return out;
}

/**
 * A loan's natural key, for recognising the same loan on a second import.
 *
 * The recorded document number identifies a mortgage uniquely where a county
 * publishes one, so it wins outright. Without it the key falls back to the
 * parcel, the lender and the origination date together — two loans on one
 * parcel are ordinary, but two from the same lender originated the same day are
 * not, and a false merge is recoverable while a silent duplicate is not.
 */
export function loanKey(property = {}, loan = {}) {
  const doc = norm(loan.recordedDocumentNumber);
  if (doc) return `doc:${doc}`;
  return [
    'fallback',
    norm(property.parcelId) || norm(property.address),
    norm(loan.lender),
    parseDay(loan.originationDate) ?? '',
  ].join('|');
}

/** A property's natural key: the parcel where there is one, else the address. */
export function propertyKey(property = {}) {
  const parcel = norm(property.parcelId);
  return parcel ? `parcel:${parcel}` : `addr:${norm(property.address)}|${norm(property.state)}`;
}
