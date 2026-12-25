/**
 * P7: every assumption on one page, with where each value came from.
 *
 * The six group tabs are where a figure is CHANGED. This is where a reader
 * checks what the model is actually running, which previously meant opening all
 * six tabs and holding them in their head.
 *
 * What is guarded is the provenance column. Collapsing "keyed 6.5%" and
 * "defaulted to 6.5%" into one display makes a deal look deliberately
 * underwritten when half of it is house assumptions — which is how a firm
 * default ends up quoted to a committee as a view.
 */

import React from 'react';
import { describe, it, expect } from 'vitest';

import DealModel from '../DealModel';
import {
  renderScreen, withScreen, click, text, buttonsByText, assertNoImpossibleNumbers,
} from '../testing/renderScreen';
import { firmDefault } from '../../lib/firmDefaults';

const noop = () => {};

const BASE = {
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

function ledger(deal = BASE, onChange = noop) {
  return <DealModel deal={deal} onChange={onChange} posture="form" onPosture={noop} />;
}

/**
 * The ledger's own table.
 *
 * Scoped by its header, not by `container.querySelector('table')`: the screen
 * also renders Sources & Uses and the debt sizing tests as tables, and a bare
 * `tbody tr` sweep collected all three — which read as fifteen groups.
 */
function ledgerTable(container) {
  click(buttonsByText(container, /^All assumptions$/)[0]);
  const table = [...container.querySelectorAll('table')].find(
    (t) => [...t.querySelectorAll('thead th')].some((th) => th.textContent.trim() === 'Assumption'),
  );
  expect(table, 'no assumption ledger table').toBeTruthy();
  return table;
}

/** Its rows as [group, label, value, source]. */
function rowsOf(container) {
  return [...ledgerTable(container).querySelectorAll('tbody tr')].map(
    (tr) => [...tr.querySelectorAll('td')].map((td) => td.textContent.trim()),
  );
}

const rowFor = (rows, label) => rows.find((r) => r[1] === label);

/** The reset button in the row for one assumption, if it has one. */
function resetButtonFor(container, label) {
  const tr = [...ledgerTable(container).querySelectorAll('tbody tr')].find(
    (row) => row.querySelectorAll('td')[1]?.textContent.trim() === label,
  );
  expect(tr, `no row for "${label}"`).toBeTruthy();
  return tr.querySelector('button');
}

describe('the ledger', () => {
  it('lists assumptions from every group, named by group', () => {
    withScreen(ledger(), (c) => {
      const rows = rowsOf(c);
      const groups = new Set(rows.map((r) => r[0]));
      expect(groups).toEqual(new Set(['Site & program', 'Dev budget', 'Revenue', 'OpEx', 'Financing', 'Exit']));
      expect(rows.length).toBeGreaterThan(15);
      assertNoImpossibleNumbers(c, 'assumption ledger');
    });
  });

  it('leaves out the fields that are not numbers', () => {
    // The deal name, the property type and the reassess toggle are not
    // assumptions with a provenance; a row reading "keyed Houston, TX" would be
    // noise in a column about where figures came from.
    withScreen(ledger(), (c) => {
      const labels = rowsOf(c).map((r) => r[1]);
      expect(labels).not.toContain('Deal name');
      expect(labels).not.toContain('Property type');
      expect(labels).not.toContain('Reassess on sale');
      expect(labels).toContain('All-in rate');
    });
  });

  it('separates a keyed figure from one that is only the firm default', () => {
    // `interestRate` is keyed at 6.5 on this deal; `rentGrowth` is not keyed at
    // all and comes from the firm's assumption set.
    withScreen(ledger(), (c) => {
      const rows = rowsOf(c);
      expect(rowFor(rows, 'All-in rate')[3]).toMatch(/^keyed/);
      expect(rowFor(rows, 'Rent growth')[3]).toBe('firm default');
    });
  });

  it('says when a keyed figure happens to equal the firm default', () => {
    // Typing the house number is not the same as not typing anything, and a
    // reader checking their own work needs to see which they did.
    const atDefault = { ...BASE, vacancyRate: firmDefault('vacancyRate', 'multifamily') };
    withScreen(ledger(atDefault), (c) => {
      expect(rowFor(rowsOf(c), 'Stabilized vacancy')[3]).toBe('keyed, at the firm default');
    });
  });

  it('names the engine default where there is no firm one', () => {
    withScreen(ledger(), (c) => {
      const rows = rowsOf(c);
      expect(rowFor(rows, 'Lease-up')[3]).toBe('engine default — property type default');
      expect(rowFor(rows, 'Construction period')[3]).toBe('engine default — construction type default');
      expect(rowFor(rows, 'In-place revenue')[3]).toBe('engine default — gross revenue when stabilised');
    });
  });

  it('says "not set" where nothing supplies a value at all', () => {
    withScreen(ledger(), (c) => {
      const rows = rowsOf(c);
      const taxBill = rowFor(rows, 'Property tax bill');
      // The bill has a placeholder, so it reads as an engine default; the
      // assessed value does too. A field with neither reads "not set".
      expect(taxBill[3]).toMatch(/engine default|not set/);
      const unset = rows.filter((r) => r[3] === 'not set');
      for (const r of unset) expect(r[2]).toBe('n/a');
    });
  });

  it('shows the value the model is running, not a blank', () => {
    withScreen(ledger(), (c) => {
      const rows = rowsOf(c);
      expect(rowFor(rows, 'All-in rate')[2]).toBe('6.50%');
      // A firm default is a running value too, and must not read as empty.
      expect(rowFor(rows, 'Rent growth')[2]).not.toBe('n/a');
      expect(rowFor(rows, 'Rent growth')[2]).toMatch(/%$/);
    });
  });
});

describe('resetting from the ledger', () => {
  it('offers a reset only on a figure that overrides the firm default', () => {
    const def = firmDefault('vacancyRate', 'multifamily');
    const overridden = { ...BASE, vacancyRate: def + 3 };

    const { container, unmount } = renderScreen(ledger(overridden));
    try {
      const rows = rowsOf(container);
      expect(rowFor(rows, 'Stabilized vacancy')[3]).toBe('keyed');
      expect(resetButtonFor(container, 'Stabilized vacancy')).toBeTruthy();

      // One reset per overriding row and no others. The base deal already
      // overrides several firm defaults — an earlier version of this test
      // assumed none did — so the invariant is the correspondence, not a count.
      const overriding = rows.filter((r) => r[3] === 'keyed').map((r) => r[1]);
      const withButtons = rows
        .map((r) => r[1])
        .filter((label) => resetButtonFor(container, label));
      expect(withButtons.sort()).toEqual(overriding.sort());
      expect(overriding).toContain('Stabilized vacancy');
    } finally {
      unmount();
    }

    withScreen(ledger(), (c) => {
      // A figure that is only the firm default has nothing to reset to.
      expect(resetButtonFor(c, 'Rent growth')).toBeNull();
    });
  });

  it('writes the firm default back when reset is clicked', () => {
    const def = firmDefault('vacancyRate', 'multifamily');
    const writes = [];
    const { container, unmount } = renderScreen(
      ledger({ ...BASE, vacancyRate: def + 3 }, (next) => writes.push(next)),
    );
    try {
      click(resetButtonFor(container, 'Stabilized vacancy'));
      expect(writes.at(-1).vacancyRate).toBeCloseTo(def, 9);
    } finally {
      unmount();
    }
  });

  it('writes an assumption-group reset under assumptions', () => {
    const def = firmDefault('rentGrowth', 'multifamily');
    const writes = [];
    const deal = { ...BASE, assumptions: { rentGrowth: def + 0.01 } };
    const { container, unmount } = renderScreen(ledger(deal, (next) => writes.push(next)));
    try {
      // This row specifically: the first reset button on the page belongs to
      // whichever assumption happens to sort first, which is not this one.
      click(resetButtonFor(container, 'Rent growth'));
      // Not at the top level: the engine merges assumptions separately, and a
      // reset written to the wrong place leaves the override still running.
      expect(writes.at(-1).assumptions.rentGrowth).toBeCloseTo(def, 9);
      expect(writes.at(-1).rentGrowth).toBeUndefined();
    } finally {
      unmount();
    }
  });
});
