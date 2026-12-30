/**
 * CSV for the loan maturity watchlist: template, import, export.
 *
 * One flat file, one row per record, because that is what a researcher actually
 * holds — a spreadsheet pasted together from a county recorder's search results.
 * A row is either a LOAN (blank Event Type) or an EVENT in that loan's history
 * (extension, modification, refinance, release, assignment), and an event row
 * attaches to the loan with the same recorded document number, or the same
 * parcel, lender and origination date. That keeps sourced history in the same
 * file as the loans it belongs to, so an export round-trips.
 *
 * Nothing here reaches the network. Import reads text the user supplies; export
 * writes a file the user downloads. There is no fetch, no scrape and no lookup.
 */

import { parseCsv } from './ingest/rentRollCsv.js';
import {
  EVENT, REVIEW, parseDay, loanKey, propertyKey, currentMaturity,
} from './watchlist.js';

/** How a problem with a row is reported. */
export const SEVERITY = {
  /** The row was not imported. */
  ERROR: 'error',
  /** The row was imported, and something about how it was read needs saying. */
  WARNING: 'warning',
};

/**
 * The template columns, in order. Import matches on these names, case- and
 * punctuation-insensitively, so a spreadsheet that renames "Parcel ID" to
 * "parcel_id" still lands.
 */
export const COLUMNS = [
  'Event Type',
  'Property Address',
  'State',
  'County',
  'Parcel ID',
  'Unit Count',
  'Owner of Record',
  'Deal ID',
  'Lender',
  'Origination Date',
  'Maturity Date',
  'New Maturity Date',
  'Recorded Date',
  'Balance',
  'Balance Date',
  'Recorded Document Number',
  'Source Link',
  'Document Reference',
  'Date Checked',
  'Property Match',
  'Source Certainty',
  'Review Status',
  'Notes',
];

const KEY = (h) => String(h).toLowerCase().replace(/[^a-z0-9]/g, '');
const COLUMN_BY_KEY = new Map(COLUMNS.map((c) => [KEY(c), c]));

/**
 * A blank template with one commented example row.
 *
 * Dates are ISO because the whole watchlist compares dates as calendar days and
 * the pilot window is defined by two boundaries; see `readDay` for what happens
 * to a slashed date.
 */
export function csvTemplate() {
  const example = {
    'Property Address': '100 Example Ave',
    State: 'OH',
    County: 'Franklin',
    'Parcel ID': '010-000100-00',
    'Unit Count': '48',
    'Owner of Record': 'Example Holdings LLC',
    Lender: 'Example Bank NA',
    'Origination Date': '2019-03-14',
    'Maturity Date': '2027-06-24',
    'Recorded Document Number': 'DOC-0001',
    'Source Link': 'https://recorder.example.gov/doc/DOC-0001',
    'Date Checked': '2026-12-20',
    'Review Status': REVIEW.NEW,
    Notes: 'Dates must be YYYY-MM-DD. Leave Event Type blank for a loan.',
  };
  return toCsvText([COLUMNS, COLUMNS.map((c) => example[c] ?? '')]);
}

function toCsvText(rows) {
  const escape = (cell) => '"' + String(cell ?? '').replace(/"/g, '""') + '"';
  return rows.map((r) => r.map(escape).join(',')).join('\r\n');
}

// ─── reading cells ───────────────────────────────────────────────────────────

const text = (v) => String(v ?? '').trim();

const US_SLASHED = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/;

/**
 * Read a date cell.
 *
 * ISO is taken as-is. A slashed date is read month-first, which is what a US
 * county recorder exports — but when BOTH parts could be a month the reading is
 * a choice, and that choice is reported as a warning naming the interpretation
 * rather than made silently. 06/07/2027 is the case: read as 7 June, and said
 * so, because a researcher who meant 6 July needs to know which one landed.
 *
 * @returns {{day:string|null, warning:string|null, invalid:boolean}}
 */
export function readDay(raw) {
  const value = text(raw);
  if (!value) return { day: null, warning: null, invalid: false };

  const iso = parseDay(value);
  if (iso) return { day: iso, warning: null, invalid: false };

  const m = US_SLASHED.exec(value);
  if (m) {
    const [, a, b, y] = m;
    const day = parseDay(`${y}-${String(a).padStart(2, '0')}-${String(b).padStart(2, '0')}`);
    if (!day) return { day: null, warning: null, invalid: true };
    const ambiguous = Number(a) <= 12 && Number(b) <= 12 && a !== b;
    return {
      day,
      warning: ambiguous ? `read "${value}" as ${day} (month first)` : null,
      invalid: false,
    };
  }
  return { day: null, warning: null, invalid: true };
}

/** A non-negative integer, or null, or invalid. */
function readCount(raw) {
  const value = text(raw).replace(/,/g, '');
  if (!value) return { value: null, invalid: false };
  if (!/^\d+$/.test(value)) return { value: null, invalid: true };
  return { value: Number(value), invalid: false };
}

/** A money figure, or null, or invalid. */
function readMoney(raw) {
  const value = text(raw).replace(/[$,\s]/g, '');
  if (!value) return { value: null, invalid: false };
  if (!/^\d+(\.\d+)?$/.test(value)) return { value: null, invalid: true };
  return { value: Number(value), invalid: false };
}

const EVENT_TYPES = new Set(Object.values(EVENT));
const REVIEW_STATES = new Set(Object.values(REVIEW));
const UNCERTAIN = /^(uncertain|unsure|unconfirmed|\?)$/i;

// ─── import ──────────────────────────────────────────────────────────────────

/**
 * Parse a watchlist CSV into properties, loans and history events.
 *
 * @returns {{properties:Array, issues:Array<{row:number, severity:string, reason:string}>}}
 *   `row` is the line number in the FILE as a spreadsheet shows it — the header
 *   is row 1 and the first record is row 2 — because a researcher fixing an
 *   import is looking at the file, not at an array index.
 */
export function parseWatchlistCsv(text_) {
  const rows = parseCsv(text_ ?? '');
  const issues = [];
  if (!rows.length) {
    return { properties: [], issues: [{ row: 0, severity: SEVERITY.ERROR, reason: 'The file is empty' }] };
  }

  const header = rows[0].map((h) => COLUMN_BY_KEY.get(KEY(h)) ?? null);
  const known = header.filter(Boolean);
  if (!known.includes('Property Address') && !known.includes('Parcel ID')) {
    return {
      properties: [],
      issues: [{
        row: 1,
        severity: SEVERITY.ERROR,
        reason: 'No "Property Address" or "Parcel ID" column; this does not look like a watchlist file',
      }],
    };
  }

  const properties = new Map();   // propertyKey -> property
  const loansByKey = new Map();   // loanKey -> { loan, property }
  const pendingEvents = [];

  for (let i = 1; i < rows.length; i += 1) {
    const lineNo = i + 1;
    const cells = rows[i];
    const get = (name) => {
      const at = header.indexOf(name);
      return at === -1 ? '' : (cells[at] ?? '');
    };
    const fail = (reason) => issues.push({ row: lineNo, severity: SEVERITY.ERROR, reason });
    const warn = (reason) => issues.push({ row: lineNo, severity: SEVERITY.WARNING, reason });

    const eventType = text(get('Event Type')).toLowerCase();
    if (eventType && !EVENT_TYPES.has(eventType)) {
      fail(`Unknown Event Type "${text(get('Event Type'))}"`);
      continue;
    }

    const address = text(get('Property Address'));
    const parcel = text(get('Parcel ID'));
    if (!address && !parcel) {
      fail('A row needs a Property Address or a Parcel ID to say which property it is about');
      continue;
    }

    // Dates first: a row with an unreadable date is not imported, because a
    // watchlist whose dates are guesses is the thing this feature must not be.
    const dayCells = {
      'Origination Date': readDay(get('Origination Date')),
      'Maturity Date': readDay(get('Maturity Date')),
      'New Maturity Date': readDay(get('New Maturity Date')),
      'Recorded Date': readDay(get('Recorded Date')),
      'Balance Date': readDay(get('Balance Date')),
      'Date Checked': readDay(get('Date Checked')),
    };
    const badDate = Object.entries(dayCells).find(([, r]) => r.invalid);
    if (badDate) {
      fail(`${badDate[0]} "${text(get(badDate[0]))}" is not a date; use YYYY-MM-DD`);
      continue;
    }
    for (const [, r] of Object.entries(dayCells)) if (r.warning) warn(r.warning);

    const units = readCount(get('Unit Count'));
    if (units.invalid) {
      fail(`Unit Count "${text(get('Unit Count'))}" is not a whole number`);
      continue;
    }
    const balance = readMoney(get('Balance'));
    if (balance.invalid) {
      fail(`Balance "${text(get('Balance'))}" is not a number`);
      continue;
    }

    const review = text(get('Review Status')).toLowerCase();
    if (review && !REVIEW_STATES.has(review)) {
      fail(`Unknown Review Status "${text(get('Review Status'))}"`);
      continue;
    }

    const propertyFields = {
      address,
      state: text(get('State')).toUpperCase(),
      county: text(get('County')),
      parcelId: parcel,
      unitCount: units.value,
      ownerOfRecord: text(get('Owner of Record')),
      dealId: text(get('Deal ID')) || null,
    };
    const pKey = propertyKey(propertyFields);
    if (!properties.has(pKey)) {
      properties.set(pKey, { id: pKey, ...propertyFields, loans: [] });
    } else {
      // Later rows fill blanks but never overwrite a value already read, so one
      // sparse row cannot blank out a property described fully by another.
      const existing = properties.get(pKey);
      for (const [k, v] of Object.entries(propertyFields)) {
        if ((existing[k] === null || existing[k] === '' || existing[k] === undefined) && v) existing[k] = v;
      }
    }
    const prop = properties.get(pKey);

    const evidence = {
      sourceLink: text(get('Source Link')),
      documentReference: text(get('Document Reference')),
      dateChecked: dayCells['Date Checked'].day,
    };

    if (eventType) {
      pendingEvents.push({
        lineNo,
        pKey,
        docNumber: text(get('Recorded Document Number')),
        lender: text(get('Lender')),
        originationDate: dayCells['Origination Date'].day,
        event: {
          type: eventType,
          recordedDate: dayCells['Recorded Date'].day,
          newMaturityDate: dayCells['New Maturity Date'].day,
          sourceLink: evidence.sourceLink,
          documentReference: evidence.documentReference,
          note: text(get('Notes')) || null,
        },
      });
      continue;
    }

    const lender = text(get('Lender'));
    if (!lender) {
      fail('A loan row needs a Lender');
      continue;
    }

    const loanFields = {
      lender,
      originationDate: dayCells['Origination Date'].day,
      maturityDate: dayCells['Maturity Date'].day,
      balance: balance.value,
      balanceDate: dayCells['Balance Date'].day,
      recordedDocumentNumber: text(get('Recorded Document Number')),
      evidence,
      propertyMatch: UNCERTAIN.test(text(get('Property Match'))) ? 'uncertain' : null,
      sourceCertainty: UNCERTAIN.test(text(get('Source Certainty'))) ? 'uncertain' : null,
      reviewStatus: review || REVIEW.NEW,
      notes: text(get('Notes')) || null,
      history: [],
      conflictingDates: [],
    };
    const lKey = loanKey(prop, loanFields);

    const seen = loansByKey.get(lKey);
    if (seen) {
      // The same loan twice in one file. If the two rows agree it is a harmless
      // repeat; if they give different maturities it is the conflicting-document
      // case, and BOTH dates are kept so the loan reads Unconfirmed rather than
      // one of them quietly winning.
      if (loanFields.maturityDate && seen.loan.maturityDate
          && loanFields.maturityDate !== seen.loan.maturityDate) {
        fail(`Conflicting Maturity Date for the same loan: ${seen.loan.maturityDate} and ${loanFields.maturityDate}`);
        pushConflict(seen.loan, loanFields.maturityDate);
      }
      continue;
    }

    loansByKey.set(lKey, { loan: { id: lKey, ...loanFields }, property: prop });
    prop.loans.push(loansByKey.get(lKey).loan);
  }

  // Events last, so an event row may appear above the loan it belongs to.
  for (const p of pendingEvents) {
    const prop = properties.get(p.pKey);
    const lKey = loanKey(prop, {
      recordedDocumentNumber: p.docNumber,
      lender: p.lender,
      originationDate: p.originationDate,
    });
    const target = loansByKey.get(lKey);
    if (!target) {
      issues.push({
        row: p.lineNo,
        severity: SEVERITY.ERROR,
        reason: `This ${p.event.type} matches no loan in the file; give the same Recorded Document Number, or the same Lender and Origination Date, as the loan row`,
      });
      continue;
    }
    target.loan.history.push(p.event);
  }

  return { properties: [...properties.values()], issues };
}

function pushConflict(loan, day) {
  const set = new Set([...(loan.conflictingDates || [])]);
  if (loan.maturityDate) set.add(loan.maturityDate);
  set.add(day);
  loan.conflictingDates = [...set];
}

// ─── merge ───────────────────────────────────────────────────────────────────

/**
 * Fold imported properties into what is already stored, WITHOUT duplicating.
 *
 * Importing the same file twice must leave the list exactly as the first import
 * left it. Loans are recognised by `loanKey` — the recorded document number
 * where the county publishes one, else parcel + lender + origination date — and
 * a loan already present is updated in place rather than appended.
 *
 * A second import that gives a DIFFERENT maturity for a known loan does not
 * overwrite it. Both dates are kept on `conflictingDates`, which makes the loan
 * read Unconfirmed, and the row is reported. Silently taking the newer file as
 * correct is how a watchlist ends up confidently wrong.
 *
 * @returns {{properties:Array, added:{properties:number, loans:number, events:number},
 *            updated:number, conflicts:Array}}
 */
export function mergeImport(existing = [], imported = []) {
  const byKey = new Map(existing.map((p) => [propertyKey(p), clone(p)]));
  const added = { properties: 0, loans: 0, events: 0 };
  const conflicts = [];
  let updated = 0;

  for (const incoming of imported) {
    const pKey = propertyKey(incoming);
    if (!byKey.has(pKey)) {
      byKey.set(pKey, { ...clone(incoming), id: incoming.id ?? pKey, loans: [] });
      added.properties += 1;
    }
    const target = byKey.get(pKey);

    for (const loan of incoming.loans || []) {
      const lKey = loanKey(target, loan);
      const at = (target.loans || []).findIndex((l) => loanKey(target, l) === lKey);
      if (at === -1) {
        target.loans.push({ ...clone(loan), id: loan.id ?? lKey });
        added.loans += 1;
        added.events += (loan.history || []).length;
        continue;
      }

      const before = target.loans[at];
      const mergedHistory = mergeHistory(before.history || [], loan.history || []);
      added.events += mergedHistory.length - (before.history || []).length;

      const clash = before.maturityDate && loan.maturityDate
        && before.maturityDate !== loan.maturityDate;
      if (clash) {
        conflicts.push({
          propertyKey: pKey,
          loanKey: lKey,
          reason: `Maturity Date differs from the stored record: ${before.maturityDate} on file, ${loan.maturityDate} imported`,
        });
      }

      const next = {
        ...before,
        // Every field except the maturity date is taken from the import where
        // it says something; blanks never erase what is stored.
        ...pick(loan, ['lender', 'balance', 'balanceDate', 'recordedDocumentNumber',
          'propertyMatch', 'sourceCertainty', 'notes', 'originationDate']),
        evidence: { ...(before.evidence || {}), ...pick(loan.evidence || {}, ['sourceLink', 'documentReference', 'dateChecked']) },
        history: mergedHistory,
        // The researcher's own status is never changed by an import.
        reviewStatus: before.reviewStatus,
        maturityDate: before.maturityDate ?? loan.maturityDate ?? null,
        conflictingDates: clash
          ? [...new Set([...(before.conflictingDates || []), before.maturityDate, loan.maturityDate])]
          : (before.conflictingDates || []),
      };
      if (JSON.stringify(next) !== JSON.stringify(before)) updated += 1;
      target.loans[at] = next;
    }
  }

  return { properties: [...byKey.values()], added, updated, conflicts };
}

/** An event is the same event when its type, recorded date and new date agree. */
const eventKey = (e) => [e.type, e.recordedDate ?? '', e.newMaturityDate ?? ''].join('|');

function mergeHistory(before, incoming) {
  const out = [...before];
  const seen = new Set(before.map(eventKey));
  for (const e of incoming) {
    if (seen.has(eventKey(e))) continue;
    seen.add(eventKey(e));
    out.push(e);
  }
  return out;
}

function pick(obj, keys) {
  const out = {};
  for (const k of keys) {
    const v = obj?.[k];
    if (v !== undefined && v !== null && v !== '') out[k] = v;
  }
  return out;
}

const clone = (x) => JSON.parse(JSON.stringify(x));

// ─── export ──────────────────────────────────────────────────────────────────

/**
 * Write the watchlist back out, loans and their sourced history together.
 *
 * The export is importable: feeding its own output back in produces the same
 * list, which is the only way to know the file is not missing something the
 * app holds. A test asserts that round trip.
 */
export function toWatchlistCsv(properties = []) {
  const rows = [COLUMNS];
  for (const p of properties) {
    for (const loan of p.loans || []) {
      rows.push(rowFor(p, loan, null));
      for (const e of loan.history || []) rows.push(rowFor(p, loan, e));
    }
  }
  return toCsvText(rows);
}

function rowFor(p, loan, event) {
  const cell = {
    'Event Type': event ? event.type : '',
    'Property Address': p.address ?? '',
    State: p.state ?? '',
    County: p.county ?? '',
    'Parcel ID': p.parcelId ?? '',
    'Unit Count': p.unitCount ?? '',
    'Owner of Record': p.ownerOfRecord ?? '',
    'Deal ID': p.dealId ?? '',
    Lender: loan.lender ?? '',
    'Origination Date': loan.originationDate ?? '',
    // A loan row carries the ORIGINAL maturity date; an extension carries the
    // new one. The current date is derived from the two, so writing the derived
    // value into the loan row would make the original unrecoverable on reimport.
    'Maturity Date': event ? '' : (loan.maturityDate ?? ''),
    'New Maturity Date': event ? (event.newMaturityDate ?? '') : '',
    'Recorded Date': event ? (event.recordedDate ?? '') : '',
    Balance: event ? '' : (loan.balance ?? ''),
    'Balance Date': event ? '' : (loan.balanceDate ?? ''),
    'Recorded Document Number': loan.recordedDocumentNumber ?? '',
    'Source Link': (event ? event.sourceLink : loan.evidence?.sourceLink) ?? '',
    'Document Reference': (event ? event.documentReference : loan.evidence?.documentReference) ?? '',
    'Date Checked': event ? '' : (loan.evidence?.dateChecked ?? ''),
    'Property Match': event ? '' : (loan.propertyMatch ?? ''),
    'Source Certainty': event ? '' : (loan.sourceCertainty ?? ''),
    'Review Status': event ? '' : (loan.reviewStatus ?? ''),
    Notes: (event ? event.note : loan.notes) ?? '',
  };
  return COLUMNS.map((c) => cell[c]);
}

/** Current maturity per loan, for a human reading the export beside the app. */
export function exportSummary(properties = []) {
  return (properties || []).flatMap((p) => (p.loans || []).map((l) => ({
    parcelId: p.parcelId,
    lender: l.lender,
    currentMaturity: currentMaturity(l).date,
  })));
}
