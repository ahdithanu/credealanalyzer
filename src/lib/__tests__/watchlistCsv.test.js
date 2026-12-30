import { describe, it, expect } from 'vitest';
import {
  COLUMNS, SEVERITY, csvTemplate, readDay,
  parseWatchlistCsv, mergeImport, toWatchlistCsv,
} from '../watchlistCsv.js';
import {
  EVIDENCE, REVIEW, EVENT, BUCKET,
  currentMaturity, evidenceState, loanState, watchlistRows, maturityBucket,
} from '../watchlist.js';

const AS_OF = '2026-12-24';

/** Build a CSV from a header-keyed object list. Synthetic records throughout. */
function csv(records) {
  const esc = (c) => '"' + String(c ?? '').replace(/"/g, '""') + '"';
  return [COLUMNS, ...records.map((r) => COLUMNS.map((c) => r[c] ?? ''))]
    .map((row) => row.map(esc).join(','))
    .join('\r\n');
}

const LOAN_A = {
  'Property Address': '100 Synthetic Ave',
  State: 'OH',
  County: 'Franklin',
  'Parcel ID': '010-000100-00',
  'Unit Count': '48',
  'Owner of Record': 'Synthetic Holdings LLC',
  Lender: 'Example Bank NA',
  'Origination Date': '2019-03-14',
  'Maturity Date': '2027-06-24',
  'Recorded Document Number': 'DOC-0001',
  'Source Link': 'https://recorder.example.gov/doc/DOC-0001',
  'Date Checked': '2026-12-20',
  'Review Status': REVIEW.NEW,
};

describe('csvTemplate', () => {
  it('is a header plus one example, and parses back as a valid loan', () => {
    const { properties, issues } = parseWatchlistCsv(csvTemplate());
    expect(issues).toEqual([]);
    expect(properties).toHaveLength(1);
    expect(properties[0].loans).toHaveLength(1);
    expect(evidenceState(properties[0].loans[0]).status).toBe(EVIDENCE.DOCUMENTED);
  });

  it('names every column the importer understands', () => {
    const header = csvTemplate().split('\r\n')[0];
    for (const c of COLUMNS) expect(header).toContain(c);
  });
});

describe('readDay', () => {
  it('takes ISO as given', () => {
    expect(readDay('2027-06-24')).toEqual({ day: '2027-06-24', warning: null, invalid: false });
  });

  it('reads an unambiguous slashed date month-first without comment', () => {
    expect(readDay('6/24/2027')).toEqual({ day: '2027-06-24', warning: null, invalid: false });
  });

  it('warns, rather than guesses silently, when both parts could be the month', () => {
    const r = readDay('06/07/2027');
    expect(r.day).toBe('2027-06-07');
    expect(r.warning).toMatch(/month first/);
  });

  it('does not warn when the two parts are the same number', () => {
    expect(readDay('06/06/2027').warning).toBeNull();
  });

  it('marks nonsense invalid and a blank as simply absent', () => {
    expect(readDay('next spring').invalid).toBe(true);
    expect(readDay('2027-02-30').invalid).toBe(true);
    expect(readDay('')).toEqual({ day: null, warning: null, invalid: false });
  });
});

describe('parseWatchlistCsv', () => {
  it('reads a loan with its property and evidence', () => {
    const { properties, issues } = parseWatchlistCsv(csv([LOAN_A]));
    expect(issues).toEqual([]);
    const [p] = properties;
    expect(p).toMatchObject({
      address: '100 Synthetic Ave', state: 'OH', county: 'Franklin',
      parcelId: '010-000100-00', unitCount: 48, ownerOfRecord: 'Synthetic Holdings LLC',
    });
    expect(p.loans[0]).toMatchObject({
      lender: 'Example Bank NA', originationDate: '2019-03-14', maturityDate: '2027-06-24',
      recordedDocumentNumber: 'DOC-0001',
    });
    expect(p.loans[0].evidence.dateChecked).toBe('2026-12-20');
  });

  it('leaves an off-market lead with no deal id', () => {
    const { properties } = parseWatchlistCsv(csv([LOAN_A]));
    expect(properties[0].dealId).toBeNull();
    const linked = parseWatchlistCsv(csv([{ ...LOAN_A, 'Deal ID': '42' }]));
    expect(linked.properties[0].dealId).toBe('42');
  });

  it('accepts renamed and reordered columns', () => {
    const text = 'parcel_id,LENDER,"maturity date",Property Address\n'
      + '010-000100-00,Example Bank NA,2027-06-24,100 Synthetic Ave';
    const { properties, issues } = parseWatchlistCsv(text);
    expect(issues).toEqual([]);
    expect(properties[0].loans[0].maturityDate).toBe('2027-06-24');
  });

  it('puts two loans on one parcel on one property', () => {
    const { properties } = parseWatchlistCsv(csv([
      LOAN_A,
      { ...LOAN_A, Lender: 'Second Lender LLC', 'Recorded Document Number': 'DOC-0002', 'Maturity Date': '2029-01-01' },
    ]));
    expect(properties).toHaveLength(1);
    expect(properties[0].loans).toHaveLength(2);
    expect(properties[0].loans.map((l) => l.lender)).toEqual(['Example Bank NA', 'Second Lender LLC']);
  });

  it('keeps a missing maturity date missing', () => {
    const { properties, issues } = parseWatchlistCsv(csv([{ ...LOAN_A, 'Maturity Date': '' }]));
    expect(issues).toEqual([]);
    const loan = properties[0].loans[0];
    expect(loan.maturityDate).toBeNull();
    expect(currentMaturity(loan).date).toBeNull();
    expect(maturityBucket(loan, AS_OF)).toBe(BUCKET.MISSING);
  });

  it('cannot mark a row documented without evidence', () => {
    const { properties } = parseWatchlistCsv(csv([{
      ...LOAN_A, 'Source Link': '', 'Date Checked': '',
    }]));
    expect(evidenceState(properties[0].loans[0]).status).toBe(EVIDENCE.NONE);
  });

  it('reads an uncertain property match as unconfirmed', () => {
    const { properties } = parseWatchlistCsv(csv([{ ...LOAN_A, 'Property Match': 'uncertain' }]));
    expect(evidenceState(properties[0].loans[0]).status).toBe(EVIDENCE.UNCONFIRMED);
  });

  describe('rows it refuses, with the row number and the reason', () => {
    const firstIssue = (records) => parseWatchlistCsv(csv(records)).issues[0];

    it('numbers rows as a spreadsheet does, header first', () => {
      const i = firstIssue([LOAN_A, { ...LOAN_A, 'Parcel ID': '', 'Property Address': '', Lender: 'X' }]);
      expect(i.row).toBe(3);                 // header 1, LOAN_A 2, the bad row 3
      expect(i.severity).toBe(SEVERITY.ERROR);
    });

    it('refuses a row that names no property', () => {
      expect(firstIssue([{ Lender: 'Example Bank NA' }]).reason)
        .toMatch(/Property Address or a Parcel ID/);
    });

    it('refuses a loan row with no lender', () => {
      expect(firstIssue([{ ...LOAN_A, Lender: '' }]).reason).toMatch(/needs a Lender/);
    });

    it('refuses an unreadable date and names the column', () => {
      const i = firstIssue([{ ...LOAN_A, 'Maturity Date': 'next spring' }]);
      expect(i.reason).toMatch(/Maturity Date "next spring" is not a date; use YYYY-MM-DD/);
    });

    it('refuses a date that does not exist', () => {
      expect(firstIssue([{ ...LOAN_A, 'Maturity Date': '2027-02-30' }]).reason)
        .toMatch(/is not a date/);
    });

    it('refuses a non-numeric unit count and a non-numeric balance', () => {
      expect(firstIssue([{ ...LOAN_A, 'Unit Count': 'about 50' }]).reason).toMatch(/whole number/);
      expect(firstIssue([{ ...LOAN_A, Balance: 'circa 4m' }]).reason).toMatch(/Balance .* not a number/);
    });

    it('refuses an unknown review status and an unknown event type', () => {
      expect(firstIssue([{ ...LOAN_A, 'Review Status': 'hot' }]).reason).toMatch(/Unknown Review Status/);
      expect(firstIssue([{ ...LOAN_A, 'Event Type': 'foreclosure' }]).reason).toMatch(/Unknown Event Type/);
    });

    it('does not import a refused row', () => {
      const { properties } = parseWatchlistCsv(csv([{ ...LOAN_A, 'Maturity Date': 'next spring' }]));
      expect(properties[0]?.loans ?? []).toHaveLength(0);
    });

    it('reports an empty file and a file that is not a watchlist', () => {
      expect(parseWatchlistCsv('').issues[0].reason).toMatch(/empty/i);
      expect(parseWatchlistCsv('Tenant,Rent\nA,100').issues[0].reason)
        .toMatch(/does not look like a watchlist file/);
    });

    it('warns without refusing on an ambiguous slashed date', () => {
      const { properties, issues } = parseWatchlistCsv(csv([{ ...LOAN_A, 'Maturity Date': '06/07/2027' }]));
      expect(issues).toHaveLength(1);
      expect(issues[0].severity).toBe(SEVERITY.WARNING);
      expect(issues[0].row).toBe(2);
      expect(properties[0].loans[0].maturityDate).toBe('2027-06-07');
    });
  });

  describe('conflicting documents', () => {
    it('reports two maturities for one loan and keeps both dates', () => {
      const { properties, issues } = parseWatchlistCsv(csv([
        LOAN_A,
        { ...LOAN_A, 'Maturity Date': '2028-01-15' },
      ]));
      const conflict = issues.find((i) => /Conflicting Maturity Date/.test(i.reason));
      expect(conflict).toBeTruthy();
      expect(conflict.row).toBe(3);
      expect(conflict.reason).toMatch(/2027-06-24 and 2028-01-15/);

      const loan = properties[0].loans[0];
      expect(loan.conflictingDates).toEqual(['2027-06-24', '2028-01-15']);
      expect(evidenceState(loan).status).toBe(EVIDENCE.UNCONFIRMED);
      // Neither date won: the loan still reports the first, qualified.
      expect(currentMaturity(loan).date).toBe('2027-06-24');
      expect(properties[0].loans).toHaveLength(1);
    });

    it('treats an identical repeat as a repeat, not a conflict', () => {
      const { properties, issues } = parseWatchlistCsv(csv([LOAN_A, LOAN_A]));
      expect(issues).toEqual([]);
      expect(properties[0].loans).toHaveLength(1);
    });
  });

  describe('history rows', () => {
    const extension = {
      'Event Type': EVENT.EXTENSION,
      'Property Address': LOAN_A['Property Address'],
      'Parcel ID': LOAN_A['Parcel ID'],
      'Recorded Document Number': 'DOC-0001',
      'Recorded Date': '2026-11-02',
      'New Maturity Date': '2029-03-01',
      'Source Link': 'https://recorder.example.gov/doc/EXT-1',
    };

    it('attaches a sourced extension and moves the current date', () => {
      const { properties, issues } = parseWatchlistCsv(csv([LOAN_A, extension]));
      expect(issues).toEqual([]);
      const loan = properties[0].loans[0];
      expect(loan.history).toHaveLength(1);
      const m = currentMaturity(loan);
      expect(m.date).toBe('2029-03-01');
      expect(m.priorMaturityDate).toBe('2027-06-24');
    });

    it('attaches an event that appears above its loan', () => {
      const { properties, issues } = parseWatchlistCsv(csv([extension, LOAN_A]));
      expect(issues).toEqual([]);
      expect(currentMaturity(properties[0].loans[0]).date).toBe('2029-03-01');
    });

    it('takes a release off the active list and keeps it in history', () => {
      const release = {
        ...extension, 'Event Type': EVENT.RELEASE,
        'New Maturity Date': '', 'Recorded Date': '2026-09-01',
        'Document Reference': 'REL-99',
      };
      const { properties } = parseWatchlistCsv(csv([LOAN_A, release]));
      const loan = properties[0].loans[0];
      expect(loanState(loan).active).toBe(false);
      expect(loan.history).toHaveLength(1);
      expect(watchlistRows(properties, { asOf: AS_OF })[0].active).toBe(false);
    });

    it('refuses an event that matches no loan, and says how to fix it', () => {
      const orphan = { ...extension, 'Recorded Document Number': 'DOC-NOPE' };
      const { issues } = parseWatchlistCsv(csv([LOAN_A, orphan]));
      const i = issues.find((x) => /matches no loan/.test(x.reason));
      expect(i.row).toBe(3);
      expect(i.reason).toMatch(/same Recorded Document Number, or the same Lender and Origination Date/);
    });

    it('does not move the date for an extension with no source', () => {
      const unsourced = { ...extension, 'Source Link': '', 'Document Reference': '' };
      const { properties } = parseWatchlistCsv(csv([LOAN_A, unsourced]));
      const loan = properties[0].loans[0];
      expect(currentMaturity(loan).date).toBe('2027-06-24');
      expect(evidenceState(loan).status).toBe(EVIDENCE.UNCONFIRMED);
    });
  });
});

describe('mergeImport — importing the same file twice', () => {
  const first = parseWatchlistCsv(csv([LOAN_A])).properties;

  it('adds nothing the second time', () => {
    const once = mergeImport([], first);
    expect(once.added).toEqual({ properties: 1, loans: 1, events: 0 });

    const twice = mergeImport(once.properties, parseWatchlistCsv(csv([LOAN_A])).properties);
    expect(twice.added).toEqual({ properties: 0, loans: 0, events: 0 });
    expect(twice.updated).toBe(0);
    expect(twice.properties).toHaveLength(1);
    expect(twice.properties[0].loans).toHaveLength(1);
    expect(twice.conflicts).toEqual([]);
  });

  it('is stable over many imports', () => {
    let state = [];
    for (let i = 0; i < 5; i += 1) {
      state = mergeImport(state, parseWatchlistCsv(csv([LOAN_A])).properties).properties;
    }
    expect(state).toHaveLength(1);
    expect(state[0].loans).toHaveLength(1);
  });

  it('recognises the same loan without a document number, by parcel and lender', () => {
    const noDoc = parseWatchlistCsv(csv([{ ...LOAN_A, 'Recorded Document Number': '' }])).properties;
    const once = mergeImport([], noDoc);
    const twice = mergeImport(once.properties, noDoc);
    expect(twice.added.loans).toBe(0);
    expect(twice.properties[0].loans).toHaveLength(1);
  });

  it('keeps two loans on one parcel apart', () => {
    const two = parseWatchlistCsv(csv([
      LOAN_A,
      { ...LOAN_A, Lender: 'Second Lender LLC', 'Recorded Document Number': 'DOC-0002' },
    ])).properties;
    const merged = mergeImport([], two);
    expect(merged.added.loans).toBe(2);
    expect(mergeImport(merged.properties, two).added.loans).toBe(0);
  });

  it('does not duplicate a history event on reimport', () => {
    const withEvent = parseWatchlistCsv(csv([
      LOAN_A,
      {
        'Event Type': EVENT.EXTENSION, 'Parcel ID': LOAN_A['Parcel ID'],
        'Recorded Document Number': 'DOC-0001', 'Recorded Date': '2026-11-02',
        'New Maturity Date': '2029-03-01', 'Source Link': 'https://x',
      },
    ])).properties;
    const once = mergeImport([], withEvent);
    expect(once.added.events).toBe(1);
    const twice = mergeImport(once.properties, withEvent);
    expect(twice.added.events).toBe(0);
    expect(twice.properties[0].loans[0].history).toHaveLength(1);
  });

  it('does not overwrite a stored maturity with a different one — it reports it', () => {
    const once = mergeImport([], first);
    const changed = parseWatchlistCsv(csv([{ ...LOAN_A, 'Maturity Date': '2028-01-15' }])).properties;
    const twice = mergeImport(once.properties, changed);

    expect(twice.conflicts).toHaveLength(1);
    expect(twice.conflicts[0].reason).toMatch(/2027-06-24 on file, 2028-01-15 imported/);
    const loan = twice.properties[0].loans[0];
    expect(loan.maturityDate).toBe('2027-06-24');
    expect(loan.conflictingDates).toEqual(expect.arrayContaining(['2027-06-24', '2028-01-15']));
    expect(evidenceState(loan).status).toBe(EVIDENCE.UNCONFIRMED);
  });

  it('fills a blank stored maturity from an import', () => {
    const blank = mergeImport([], parseWatchlistCsv(csv([{ ...LOAN_A, 'Maturity Date': '' }])).properties);
    expect(blank.properties[0].loans[0].maturityDate).toBeNull();
    const filled = mergeImport(blank.properties, first);
    expect(filled.properties[0].loans[0].maturityDate).toBe('2027-06-24');
    expect(filled.conflicts).toEqual([]);
  });

  it('never changes the researcher\'s own review status', () => {
    const once = mergeImport([], first);
    once.properties[0].loans[0].reviewStatus = REVIEW.PURSUING;
    const twice = mergeImport(once.properties, parseWatchlistCsv(csv([
      { ...LOAN_A, 'Review Status': REVIEW.PASSED },
    ])).properties);
    expect(twice.properties[0].loans[0].reviewStatus).toBe(REVIEW.PURSUING);
  });

  it('does not mutate the stored list it was given', () => {
    const once = mergeImport([], first);
    const snapshot = JSON.stringify(once.properties);
    mergeImport(once.properties, parseWatchlistCsv(csv([{ ...LOAN_A, Balance: '4000000' }])).properties);
    expect(JSON.stringify(once.properties)).toBe(snapshot);
  });
});

describe('toWatchlistCsv', () => {
  it('carries the sources', () => {
    const { properties } = parseWatchlistCsv(csv([LOAN_A]));
    const out = toWatchlistCsv(properties);
    expect(out).toContain('https://recorder.example.gov/doc/DOC-0001');
    expect(out).toContain('2026-12-20');
    expect(out).toContain('DOC-0001');
  });

  it('round-trips: its own output imports to the same list', () => {
    const { properties } = parseWatchlistCsv(csv([
      LOAN_A,
      { ...LOAN_A, Lender: 'Second Lender LLC', 'Recorded Document Number': 'DOC-0002', 'Maturity Date': '2029-01-01' },
      {
        'Event Type': EVENT.EXTENSION, 'Parcel ID': LOAN_A['Parcel ID'],
        'Property Address': LOAN_A['Property Address'],
        'Recorded Document Number': 'DOC-0001', 'Recorded Date': '2026-11-02',
        'New Maturity Date': '2029-03-01', 'Source Link': 'https://recorder.example.gov/doc/EXT-1',
      },
    ]));
    const again = parseWatchlistCsv(toWatchlistCsv(properties));
    expect(again.issues).toEqual([]);
    expect(JSON.stringify(again.properties)).toBe(JSON.stringify(properties));
  });

  it('writes the original maturity on the loan row, not the extended one', () => {
    // Writing the derived current date into the loan row would make the
    // original unrecoverable, and the prior date is half of what an extension
    // tells you.
    const { properties } = parseWatchlistCsv(csv([
      LOAN_A,
      {
        'Event Type': EVENT.EXTENSION, 'Parcel ID': LOAN_A['Parcel ID'],
        'Recorded Document Number': 'DOC-0001', 'Recorded Date': '2026-11-02',
        'New Maturity Date': '2029-03-01', 'Source Link': 'https://x',
      },
    ]));
    expect(currentMaturity(properties[0].loans[0]).date).toBe('2029-03-01');
    const lines = toWatchlistCsv(properties).split('\r\n');
    expect(lines[1]).toContain('2027-06-24');
    expect(lines[1]).not.toContain('2029-03-01');
    expect(lines[2]).toContain('2029-03-01');
  });

  it('escapes a comma and a quote in an address', () => {
    const { properties } = parseWatchlistCsv(csv([{
      ...LOAN_A, 'Property Address': '1 "The Oaks", Unit 3', 'Parcel ID': '',
    }]));
    const again = parseWatchlistCsv(toWatchlistCsv(properties));
    expect(again.properties[0].address).toBe('1 "The Oaks", Unit 3');
  });

  it('writes a header alone for an empty watchlist', () => {
    expect(toWatchlistCsv([]).split('\r\n')).toHaveLength(1);
  });
});
