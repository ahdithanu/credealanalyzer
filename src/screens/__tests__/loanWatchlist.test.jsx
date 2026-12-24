/**
 * The watchlist screen.
 *
 * What is guarded here is the separation the brief asks for: the maturity date,
 * the evidence behind it and the researcher's own review status are three
 * columns, and no rendering collapses them into one. Plus the two readings that
 * must appear as words rather than as blanks — Missing and Unconfirmed.
 */

import React from 'react';
import { describe, it, expect } from 'vitest';

import LoanWatchlist from '../LoanWatchlist';
import {
  withScreen, click, setValue, text, buttonsByText, assertNoImpossibleNumbers,
} from '../testing/renderScreen';
import { EVENT, REVIEW, BUCKET_LABEL, BUCKET } from '../../lib/watchlist';
import { COLUMNS } from '../../lib/watchlistCsv';

const AS_OF = '2026-12-24';

const loan = (over = {}) => ({
  id: 'doc:doc-0001',
  lender: 'Example Bank NA',
  originationDate: '2019-03-14',
  maturityDate: '2027-06-24',
  recordedDocumentNumber: 'DOC-0001',
  evidence: { sourceLink: 'https://recorder.example.gov/doc/DOC-0001', dateChecked: '2026-12-20' },
  reviewStatus: REVIEW.NEW,
  history: [],
  conflictingDates: [],
  ...over,
});

const property = (over = {}) => ({
  id: 'parcel:010-000100-00',
  address: '100 Synthetic Ave',
  state: 'OH',
  county: 'Franklin',
  parcelId: '010-000100-00',
  unitCount: 48,
  ownerOfRecord: 'Synthetic Holdings LLC',
  dealId: null,
  loans: [loan()],
  ...over,
});

const screen = (properties, over = {}) => (
  <LoanWatchlist properties={properties} asOf={AS_OF} onChange={() => {}} {...over} />
);

/** The cell under a named header, for the first data row. */
function cellUnder(container, header) {
  const headers = [...container.querySelectorAll('thead th')].map((th) => th.textContent.trim());
  const at = headers.indexOf(header);
  expect(at, `no "${header}" column; saw ${headers.join(' | ')}`).toBeGreaterThan(-1);
  const row = container.querySelector('tbody tr');
  return row.querySelectorAll('td')[at]?.textContent ?? '';
}

describe('the three statuses stay three columns', () => {
  it('renders maturity, evidence and review separately', () => {
    withScreen(screen([property()]), (c) => {
      const headers = [...c.querySelectorAll('thead th')].map((th) => th.textContent.trim());
      expect(headers).toContain('Current maturity');
      expect(headers).toContain('Evidence');
      expect(headers).toContain('Review');
      expect(cellUnder(c, 'Current maturity')).toContain('2027-06-24');
      expect(cellUnder(c, 'Evidence')).toBe('Documented');
      assertNoImpossibleNumbers(c, 'watchlist');
    });
  });

  it('shows no combined status column', () => {
    withScreen(screen([property()]), (c) => {
      const headers = [...c.querySelectorAll('thead th')].map((th) => th.textContent.trim());
      expect(headers).not.toContain('Status');
      expect(headers).not.toContain('Score');
    });
  });

  it('says plainly that this is not a seller-intent score', () => {
    withScreen(screen([property()]), (c) => {
      expect(text(c)).toMatch(/not evidence that anyone wants to sell/i);
      expect(text(c)).not.toMatch(/seller intent score|likelihood to sell/i);
    });
  });
});

describe('what the maturity column reads', () => {
  it('reads Missing when there is no date, not a blank', () => {
    withScreen(screen([property({ loans: [loan({ maturityDate: null })] })]), (c) => {
      expect(cellUnder(c, 'Current maturity')).toBe('Missing');
      expect(cellUnder(c, 'Window')).toBe(BUCKET_LABEL[BUCKET.MISSING]);
    });
  });

  it('keeps the prior date visible after a documented extension', () => {
    const extended = property({
      loans: [loan({
        history: [{
          type: EVENT.EXTENSION, recordedDate: '2026-11-02',
          newMaturityDate: '2029-03-01', sourceLink: 'https://recorder.example.gov/doc/EXT-1',
        }],
      })],
    });
    withScreen(screen([extended]), (c) => {
      const cell = cellUnder(c, 'Current maturity');
      expect(cell).toContain('2029-03-01');
      expect(cell).toContain('was 2027-06-24');
      expect(cellUnder(c, 'Evidence')).toBe('Documented');
    });
  });

  it('shows both dates and Unconfirmed when documents disagree', () => {
    const conflicted = property({
      loans: [loan({ conflictingDates: ['2027-06-24', '2028-01-15'] })],
    });
    withScreen(screen([conflicted]), (c) => {
      expect(cellUnder(c, 'Current maturity')).toContain('2028-01-15');
      expect(cellUnder(c, 'Evidence')).toBe('Unconfirmed');
    });
  });

  it('reads No source where nothing stands behind the date', () => {
    withScreen(screen([property({ loans: [loan({ evidence: {} })] })]), (c) => {
      expect(cellUnder(c, 'Evidence')).toBe('No source');
    });
  });
});

describe('the active list', () => {
  const released = property({
    loans: [loan({
      history: [{ type: EVENT.RELEASE, recordedDate: '2026-09-01', documentReference: 'REL-99' }],
    })],
  });

  it('drops a released loan until asked for it', () => {
    withScreen(screen([released]), (c) => {
      expect(c.querySelectorAll('tbody tr')).toHaveLength(1);
      expect(text(c)).toMatch(/No loans match these filters/);

      click([...c.querySelectorAll('input[type=checkbox]')][0]);
      expect(text(c)).toContain('Example Bank NA');
      expect(text(c)).toContain('Released');
    });
  });

  it('counts only active loans in the bucket chips', () => {
    withScreen(screen([released, property({ id: 'p2', parcelId: 'other', loans: [loan({ id: 'l2' })] })]), (c) => {
      // Anchored, because the Ohio preset button's own label also says "6–18 months".
      const chip = buttonsByText(c, /^6–18 months \(/)[0];
      expect(chip.textContent).toContain('(1)');
    });
  });

  it('shows two loans on one parcel as two rows', () => {
    const twoLoans = property({
      loans: [
        loan({ id: 'senior', recordedDocumentNumber: 'DOC-1' }),
        loan({ id: 'supplemental', lender: 'Second Lender LLC', recordedDocumentNumber: 'DOC-2', maturityDate: '2029-01-01' }),
      ],
    });
    withScreen(screen([twoLoans]), (c) => {
      expect(c.querySelectorAll('tbody tr')).toHaveLength(2);
      expect(text(c)).toContain('Second Lender LLC');
    });
  });
});

describe('filters', () => {
  const portfolio = [
    property({ id: 'a', parcelId: 'a', state: 'OH', unitCount: 48 }),
    property({ id: 'b', parcelId: 'b', state: 'KY', unitCount: 48, loans: [loan({ id: 'lb' })] }),
    property({ id: 'c', parcelId: 'c', state: 'OH', unitCount: 900, loans: [loan({ id: 'lc' })] }),
    property({
      id: 'd', parcelId: 'd', state: 'OH', unitCount: 48,
      loans: [loan({ id: 'ld', propertyMatch: 'uncertain' })],
    }),
  ];

  it('applies the Ohio pilot preset and takes it off again', () => {
    withScreen(screen(portfolio), (c) => {
      expect(c.querySelectorAll('tbody tr')).toHaveLength(4);

      const preset = buttonsByText(c, /Ohio pilot/)[0];
      click(preset);
      // Ohio, 4–300 units, documented, 6–18 months: only the first qualifies.
      expect(c.querySelectorAll('tbody tr')).toHaveLength(1);
      // Asserted on the table, not the page: the state filter's dropdown lists
      // KY as an option whatever the table shows.
      expect(c.querySelector('tbody').textContent).not.toContain('KY');

      click(buttonsByText(c, /Ohio pilot/)[0]);
      expect(c.querySelectorAll('tbody tr')).toHaveLength(4);
    });
  });

  it('filters by state', () => {
    withScreen(screen(portfolio), (c) => {
      setValue(c.querySelector('#wl-state'), 'KY');
      expect(c.querySelectorAll('tbody tr')).toHaveLength(1);
    });
  });

  it('filters by unit count', () => {
    withScreen(screen(portfolio), (c) => {
      setValue(c.querySelector('#wl-min'), '4');
      setValue(c.querySelector('#wl-max'), '300');
      expect(c.querySelectorAll('tbody tr')).toHaveLength(3);
    });
  });

  it('filters by evidence', () => {
    withScreen(screen(portfolio), (c) => {
      click(buttonsByText(c, /^Unconfirmed$/)[0]);
      expect(c.querySelectorAll('tbody tr')).toHaveLength(1);
    });
  });
});

describe('review status is the researcher\'s', () => {
  it('changes only the review status of the loan it was set on', () => {
    let next = null;
    const props = [property()];
    withScreen(screen(props, { onChange: (p) => { next = p; } }), (c) => {
      const select = c.querySelector('tbody select');
      setValue(select, REVIEW.PURSUING);
    });
    expect(next[0].loans[0].reviewStatus).toBe(REVIEW.PURSUING);
    // Nothing else about the record moved.
    expect(next[0].loans[0].maturityDate).toBe('2027-06-24');
    expect(next[0].loans[0].evidence).toEqual(props[0].loans[0].evidence);
  });
});

describe('import', () => {
  const csvText = [
    COLUMNS.join(','),
    ['', '200 Imported Way', 'OH', 'Hamilton', '020-2', '12', 'Owner LLC', '',
      'Import Bank', '2020-01-01', '2027-09-01', '', '', '', '', 'DOC-9',
      'https://recorder.example.gov/doc/DOC-9', '', '2026-12-01', '', '', 'new', ''].join(','),
  ].join('\n');

  it('imports pasted rows and reports what landed', () => {
    let next = null;
    withScreen(screen([], { onChange: (p) => { next = p; } }), (c) => {
      setValue(c.querySelector('textarea'), csvText);
      click(buttonsByText(c, /Import pasted rows/)[0]);
      expect(text(c)).toMatch(/Added 1 properties, 1 loans/);
      expect(text(c)).toMatch(/No problems found/);
    });
    expect(next).toHaveLength(1);
    expect(next[0].loans[0].lender).toBe('Import Bank');
  });

  it('does not duplicate on a second import of the same rows', () => {
    let state = [];
    const onChange = (p) => { state = p; };
    withScreen(screen(state, { onChange }), (c) => {
      setValue(c.querySelector('textarea'), csvText);
      click(buttonsByText(c, /Import pasted rows/)[0]);
    });
    expect(state[0].loans).toHaveLength(1);

    const first = state;
    withScreen(screen(first, { onChange }), (c) => {
      setValue(c.querySelector('textarea'), csvText);
      click(buttonsByText(c, /Import pasted rows/)[0]);
      expect(text(c)).toMatch(/Added 0 properties, 0 loans/);
    });
    expect(state).toHaveLength(1);
    expect(state[0].loans).toHaveLength(1);
  });

  it('lists a bad row with its row number and reason', () => {
    const bad = [COLUMNS.join(','), ',,,,,,,,,,next spring,,,,,,,,,,,,'].join('\n');
    withScreen(screen([]), (c) => {
      setValue(c.querySelector('textarea'), bad);
      click(buttonsByText(c, /Import pasted rows/)[0]);
      expect(text(c)).toMatch(/Row 2:/);
      expect(text(c)).toMatch(/not imported/);
    });
  });

  it('reports a conflict without overwriting the stored date', () => {
    const conflicting = csvText.replace('2027-09-01', '2028-02-02');
    let state = [];
    const onChange = (p) => { state = p; };
    withScreen(screen(state, { onChange }), (c) => {
      setValue(c.querySelector('textarea'), csvText);
      click(buttonsByText(c, /Import pasted rows/)[0]);
    });
    withScreen(screen(state, { onChange }), (c) => {
      setValue(c.querySelector('textarea'), conflicting);
      click(buttonsByText(c, /Import pasted rows/)[0]);
      expect(text(c)).toMatch(/disagree with the import/);
      expect(text(c)).toMatch(/nothing was overwritten/);
    });
    expect(state[0].loans[0].maturityDate).toBe('2027-09-01');
  });
});

describe('manual entry', () => {
  it('adds an off-market lead with no deal and no maturity date', () => {
    let next = null;
    withScreen(screen([], { onChange: (p) => { next = p; } }), (c) => {
      click(buttonsByText(c, /Add record/)[0]);
      setValue(c.querySelector('input[aria-label="Property address"]'), '300 Lead St');
      setValue(c.querySelector('input[aria-label="Lender"]'), 'Lead Bank');
      click(buttonsByText(c, /Add to watchlist/)[0]);
    });
    expect(next).toHaveLength(1);
    expect(next[0].address).toBe('300 Lead St');
    expect(next[0].dealId).toBeNull();
    expect(next[0].loans[0].maturityDate).toBeNull();
  });

  it('will not add a record with no lender', () => {
    withScreen(screen([]), (c) => {
      click(buttonsByText(c, /Add record/)[0]);
      setValue(c.querySelector('input[aria-label="Property address"]'), '300 Lead St');
      expect(buttonsByText(c, /Add to watchlist/)[0].disabled).toBe(true);
      expect(text(c)).toMatch(/lender and either an address or a parcel ID/i);
    });
  });

  it('says that a blank maturity stays Missing', () => {
    withScreen(screen([]), (c) => {
      click(buttonsByText(c, /Add record/)[0]);
      expect(text(c)).toMatch(/never estimated from the origination date/i);
    });
  });

  it('offers a deal link without requiring one', () => {
    withScreen(screen([], { deals: [{ id: 7, name: 'Ashvale' }] }), (c) => {
      click(buttonsByText(c, /Add record/)[0]);
      const select = c.querySelector('select[aria-label="Link to a deal (optional)"]');
      expect(select.value).toBe('');
      expect(select.textContent).toContain('Off-market lead');
      expect(select.textContent).toContain('Ashvale');
    });
  });
});

describe('empty and degenerate states', () => {
  it('invites a first record rather than showing an empty table', () => {
    withScreen(screen([]), (c) => {
      expect(text(c)).toMatch(/Nothing on the watchlist yet/);
      assertNoImpossibleNumbers(c, 'empty watchlist');
    });
  });

  it('renders a property with no loans, no units and no parcel without NaN', () => {
    withScreen(screen([{ id: 'x', address: '', loans: [] }]), (c) => {
      assertNoImpossibleNumbers(c, 'bare property');
    });
  });

  it('renders a loan whose every optional field is absent', () => {
    withScreen(screen([{
      id: 'y', address: '', state: '', county: '', parcelId: '', unitCount: null,
      loans: [{ id: 'z', lender: '', evidence: {}, history: [], conflictingDates: [] }],
    }]), (c) => {
      assertNoImpossibleNumbers(c, 'bare loan');
      expect(cellUnder(c, 'Current maturity')).toBe('Missing');
      expect(cellUnder(c, 'Units')).toBe('—');
    });
  });

  it('disables Export until there is something to export', () => {
    withScreen(screen([]), (c) => {
      expect(buttonsByText(c, /Export CSV/)[0].disabled).toBe(true);
    });
    withScreen(screen([property()]), (c) => {
      expect(buttonsByText(c, /Export CSV/)[0].disabled).toBe(false);
    });
  });
});
