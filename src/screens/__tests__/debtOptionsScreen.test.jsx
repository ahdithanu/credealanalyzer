/**
 * Several term sheets against one deal, on a screen.
 *
 * What is guarded: the table leads with the BINDING TEST rather than the loan
 * amount, it offers no winner column, it says so when every lender is stopped
 * the same way, and it seeds nothing — an invented quote would sit under a
 * lender's name looking like an offer somebody made.
 */

import React from 'react';
import { describe, it, expect } from 'vitest';

import DebtOptions from '../DebtOptions';
import {
  renderScreen, withScreen, click, setValue, text, buttonsByText, assertNoImpossibleNumbers,
} from '../testing/renderScreen';
import { RATE_TYPE } from '../../lib/debtOptions';

const noop = () => {};

const DEAL = {
  id: 1,
  name: 'Ashvale Commons',
  propertyType: 'multifamily',
  constructionType: 'acquisition',
  location: 'Houston, TX',
  purchasePrice: 12_000_000,
  constructionCost: 150_000,
  buildingSize: 90_000,
  units: 120,
  grossRevenue: 1_900_000,
  vacancyRate: 6,
  operatingExpenseRatio: 42,
  downPayment: 30,
  interestRate: 6.5,
  loanTerm: 30,
  exitCapRate: 5.75,
  holdPeriod: 5,
  waterfall: null,
};

const AGENCY = {
  key: 'agency', lender: 'Agency', product: '10yr fixed', rateType: RATE_TYPE.FIXED,
  interestRate: 5.9, loanTerm: 30, maxLTC: 0.65, minDSCR: 1.25, minDebtYield: 0.08,
  originationFeePct: 0.5,
};
const BRIDGE = {
  key: 'bridge', lender: 'Bridge', product: 'floating + cap', rateType: RATE_TYPE.FLOATING,
  interestRate: 8.5, loanTerm: 30, maxLTC: 0.80, minDSCR: 1.05, minDebtYield: 0.07,
  originationFeePct: 2,
};

const screen = (termSheets, onChange = noop) => (
  <DebtOptions deal={termSheets ? { ...DEAL, termSheets } : DEAL} onChange={onChange} />
);

/** Rows of the comparison table, found by its own header. */
function comparisonRows(container) {
  const table = [...container.querySelectorAll('table')].find(
    (t) => [...t.querySelectorAll('thead th')].some((th) => th.textContent.trim() === 'Binding test'),
  );
  if (!table) return [];
  return [...table.querySelectorAll('tbody tr')].map(
    (tr) => [...tr.querySelectorAll('td')].map((td) => td.textContent.trim()),
  );
}

describe('with no quotes', () => {
  it('asks for one and seeds nothing', () => {
    withScreen(screen(null), (c) => {
      expect(text(c)).toMatch(/No quotes yet/);
      expect(text(c)).toMatch(/Nothing is seeded here/);
      expect(comparisonRows(c)).toEqual([]);
      assertNoImpossibleNumbers(c, 'debt options, empty');
    });
  });

  it('adds a blank term sheet', () => {
    let next = null;
    withScreen(screen(null, (d) => { next = d; }), (c) => {
      click(buttonsByText(c, /^Add term sheet$/)[0]);
    });
    expect(next.termSheets).toHaveLength(1);
    // Blank, with no rate and no term: unpriceable until somebody types a quote.
    expect(next.termSheets[0].interestRate).toBeUndefined();
    expect(next.termSheets[0].loanTerm).toBeUndefined();
  });
});

describe('the comparison table', () => {
  it('leads with the binding test, not the loan amount', () => {
    withScreen(screen([AGENCY, BRIDGE]), (c) => {
      const headers = [...c.querySelectorAll('thead th')].map((th) => th.textContent.trim());
      // The actionable half: an LTC-bound deal is solved with more equity and a
      // coverage-bound one is not solved with equity at all.
      expect(headers.indexOf('Binding test')).toBeLessThan(headers.indexOf('Loan'));
    });
  });

  it('prices every quote and names the test that stopped it', () => {
    withScreen(screen([AGENCY, BRIDGE]), (c) => {
      const rows = comparisonRows(c);
      expect(rows).toHaveLength(2);
      expect(rows[0][0]).toContain('Agency');
      expect(rows[0][1]).toBe('coverage');
      expect(rows[1][1]).toBe('coverage');
      assertNoImpossibleNumbers(c, 'debt options, priced');
    });
  });

  it('has no winner, score or recommendation anywhere on the page', () => {
    withScreen(screen([AGENCY, BRIDGE]), (c) => {
      expect(text(c)).not.toMatch(/\bwinner\b|\brecommended\b|\bbest quote\b|\bscore\b|\brank\b/i);
    });
  });

  it('names a leader on each axis without ranking the options', () => {
    withScreen(screen([AGENCY, BRIDGE]), (c) => {
      expect(text(c)).toContain('Most proceeds');
      expect(text(c)).toContain('Least equity');
      expect(text(c)).toContain('Most coverage');
    });
  });

  it('says when every lender is stopped the same way, and what to do about it', () => {
    withScreen(screen([AGENCY, BRIDGE]), (c) => {
      expect(text(c)).toMatch(/Every lender is stopped by the same test/);
      expect(text(c)).toMatch(/More equity does not fix a coverage-bound deal/);
      expect(text(c)).toMatch(/fourth lender is the wrong phone call/);
    });
  });

  it('warns that a floating quote is not comparable with a fixed one', () => {
    withScreen(screen([AGENCY, BRIDGE]), (c) => {
      expect(text(c)).toMatch(/Not apples to apples/);
      expect(text(c)).toMatch(/today’s index/);
      // The figures still stand; it is the comparison that is qualified.
      expect(text(c)).toMatch(/figures above stand/);
    });
  });

  it('calls two fixed quotes comparable', () => {
    const bank = { ...BRIDGE, key: 'bank', lender: 'Bank', rateType: RATE_TYPE.FIXED };
    withScreen(screen([AGENCY, bank]), (c) => {
      expect(text(c)).not.toMatch(/Not apples to apples/);
    });
  });

  it('says one quote is not a comparison', () => {
    withScreen(screen([AGENCY]), (c) => {
      expect(text(c)).toMatch(/One quote is not a comparison/);
      expect(text(c)).not.toMatch(/Every lender is stopped/);
    });
  });

  it('shows an unpriceable quote in the table rather than hiding it', () => {
    const blank = { key: 'blank', lender: 'No terms yet' };
    withScreen(screen([AGENCY, blank]), (c) => {
      const rows = comparisonRows(c);
      expect(rows).toHaveLength(2);
      expect(rows[1][0]).toContain('No terms yet');
      expect(rows[1][7]).toMatch(/not priced/);
      // And it cannot lead an axis by being absent from it.
      expect(text(c)).toMatch(/Most proceeds: Agency/);
    });
  });

  it('blames the deal, not the lender, when the deal is incomplete', () => {
    const blankDeal = { ...DEAL, termSheets: [AGENCY] };
    delete blankDeal.grossRevenue;
    withScreen(<DebtOptions deal={blankDeal} onChange={noop} />, (c) => {
      expect(text(c)).toMatch(/could not\s+be priced because the deal itself is incomplete|deal itself is incomplete/);
      expect(text(c)).toMatch(/not a term sheet problem/);
      assertNoImpossibleNumbers(c, 'debt options, incomplete deal');
    });
  });
});

describe('editing a term sheet', () => {
  const edit = (label, value) => {
    let next = null;
    const { container, unmount } = renderScreen(screen([AGENCY], (d) => { next = d; }));
    try {
      setValue(container.querySelector(`[aria-label="${label}"]`), value);
    } finally {
      unmount();
    }
    return next.termSheets[0];
  };

  it('edits the lender, the rate and the credit box', () => {
    expect(edit('Lender 1', 'Agency II').lender).toBe('Agency II');
    expect(edit('Rate 1', '6.1').interestRate).toBe(6.1);
    expect(edit('Max LTC 1', '0.7').maxLTC).toBe(0.7);
    expect(edit('Points 1', '1.5').originationFeePct).toBe(1.5);
  });

  it('clears a field back to undefined rather than to zero', () => {
    // A blank credit-box field falls back to the firm's own limits; a zero is a
    // policy of no leverage. The two must not be the same keystroke.
    expect(edit('Max LTC 1', '').maxLTC).toBeUndefined();
    expect(edit('Rate 1', '').interestRate).toBeUndefined();
  });

  it('switches a quote to floating', () => {
    expect(edit('Rate type 1', RATE_TYPE.FLOATING).rateType).toBe(RATE_TYPE.FLOATING);
  });

  it('removes a quote, and drops the list when the last one goes', () => {
    let next = null;
    const { container, unmount } = renderScreen(screen([AGENCY], (d) => { next = d; }));
    try {
      click(container.querySelector('[aria-label="Remove term sheet 1"]'));
    } finally {
      unmount();
    }
    expect(next.termSheets).toBeUndefined();
  });

  it('shows the firm fallback as a placeholder on a blank credit box', () => {
    withScreen(screen([{ key: 'k', lender: 'L', interestRate: 6, loanTerm: 30 }]), (c) => {
      expect(c.querySelector('[aria-label="Max LTC 1"]').placeholder).toBe('firm');
    });
  });
});
