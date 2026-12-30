/**
 * The watchlist inside the app shell.
 *
 * Two things only this level can prove: that the screen opens with no deal
 * selected and no deals at all — an off-market lead must not require a deal
 * entry — and that what a researcher enters is still there after a reload,
 * with the saved deals untouched.
 */

import React from 'react';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';

import App from '../../App';
import { renderScreen, withScreen, click, setValue, text, buttonsByText } from '../testing/renderScreen';
import { saveDeals, loadDeals, __internals as dealInternals } from '../../lib/storage';
import { loadWatchlist, clearWatchlist } from '../../lib/watchlistStore';

beforeEach(() => window.localStorage.clear());
afterEach(() => { clearWatchlist(); window.localStorage.clear(); });

/** The rail button for a view, found by its title. */
const rail = (c, title) => [...c.querySelectorAll('button')].find((b) => b.title === title);

describe('reaching the watchlist', () => {
  it('opens with an empty pipeline and no deal selected', () => {
    // Deliberately saved EMPTY rather than left unsaved: unsaved seeds the
    // sample portfolio, and the case under test is a user with no deals.
    saveDeals([]);
    withScreen(<App />, (c) => {
      // The precondition, restated after the merge. This used to assert "No
      // deals yet", the app-level empty state. The pipeline now renders BEFORE
      // that check - deliberately, so the Import deal control stays reachable
      // when you have no deals and a file in your hand - so a zero-deal user
      // lands on the pipeline's own empty row instead. The guarantee this test
      // exists for is unchanged and is asserted below: the watchlist opens
      // with no deals and no deal selected.
      expect(text(c)).toMatch(/No deals match this view/);
      click(rail(c, 'Loan Watchlist'));
      expect(text(c)).toMatch(/Loan maturity watchlist/);
      expect(text(c)).not.toMatch(/No deals yet/);
      expect(text(c)).not.toMatch(/Select a deal from the pipeline/);
      expect(text(c)).toMatch(/Nothing on the watchlist yet/);
    });
  });

  it('does not appear on the pipeline or change it', () => {
    saveDeals([{ id: 1, name: 'Ashvale', propertyType: 'multifamily', purchasePrice: 12_000_000 }]);
    withScreen(<App />, (c) => {
      expect(text(c)).toContain('Ashvale');
      expect(text(c)).not.toMatch(/Loan maturity watchlist/);
    });
  });
});

describe('persistence', () => {
  it('keeps a manually added record across a reload', () => {
    saveDeals([]);
    const first = renderScreen(<App />);
    try {
      click(rail(first.container, 'Loan Watchlist'));
      click(buttonsByText(first.container, /Add record/)[0]);
      setValue(first.container.querySelector('input[aria-label="Property address"]'), '400 Persisted Rd');
      setValue(first.container.querySelector('input[aria-label="State"]'), 'OH');
      setValue(first.container.querySelector('input[aria-label="Lender"]'), 'Persistent Bank');
      setValue(first.container.querySelector('input[aria-label="Maturity date (YYYY-MM-DD)"]'), '2027-09-01');
      click(buttonsByText(first.container, /Add to watchlist/)[0]);
      expect(text(first.container)).toContain('400 Persisted Rd');
    } finally {
      first.unmount();
    }

    // It reached storage, not just component state.
    const stored = loadWatchlist();
    expect(stored.properties).toHaveLength(1);
    expect(stored.properties[0].loans[0].lender).toBe('Persistent Bank');

    withScreen(<App />, (c) => {
      click(rail(c, 'Loan Watchlist'));
      expect(text(c)).toContain('400 Persisted Rd');
      expect(text(c)).toContain('2027-09-01');
    });
  });

  it('leaves saved deals and their underwriting untouched', () => {
    const deal = {
      id: 1, name: 'Ashvale', propertyType: 'multifamily', constructionType: 'acquisition',
      location: 'Houston, TX', purchasePrice: 12_000_000, constructionCost: 150_000,
      buildingSize: 90_000, units: 120, grossRevenue: 1_900_000, vacancyRate: 6,
      operatingExpenseRatio: 42, downPayment: 30, interestRate: 6.5, loanTerm: 30,
      exitCapRate: 5.75, holdPeriod: 5, waterfall: null,
    };
    saveDeals([deal]);
    const before = window.localStorage.getItem(dealInternals.STORAGE_KEY);

    const app = renderScreen(<App />);
    let irrBefore;
    try {
      // The deal's own returns, as the app computed them before any watchlist work.
      irrBefore = loadDeals().deals[0];
      click(rail(app.container, 'Loan Watchlist'));
      click(buttonsByText(app.container, /Add record/)[0]);
      setValue(app.container.querySelector('input[aria-label="Property address"]'), '500 Unrelated Way');
      setValue(app.container.querySelector('input[aria-label="Lender"]'), 'Some Bank');
      click(buttonsByText(app.container, /Add to watchlist/)[0]);
    } finally {
      app.unmount();
    }

    // NOT byte-identity: App rewrites the deals key once on mount, which
    // refreshes `savedAt`. That is pre-existing behaviour and has nothing to do
    // with the watchlist, so the assertion is that `savedAt` is the ONLY thing
    // that moved — which says more than a byte comparison would, since it names
    // what is allowed to change.
    const after = JSON.parse(window.localStorage.getItem(dealInternals.STORAGE_KEY));
    const was = JSON.parse(before);
    const changed = [...new Set([...Object.keys(was), ...Object.keys(after)])]
      .filter((k) => JSON.stringify(was[k]) !== JSON.stringify(after[k]));
    expect(changed).toEqual(['savedAt']);
    expect(after.deals).toEqual(was.deals);
    expect(loadDeals().deals[0]).toEqual(irrBefore);
    expect(loadWatchlist().properties).toHaveLength(1);
  });

  it('starts empty rather than seeding examples', () => {
    // The deals store seeds a sample portfolio when nothing was ever saved.
    // The watchlist must not: a sample lead is indistinguishable from a real
    // one once it is in the list, and somebody would call the owner.
    withScreen(<App />, (c) => {
      click(rail(c, 'Loan Watchlist'));
      expect(text(c)).toMatch(/Nothing on the watchlist yet/);
      expect(c.querySelectorAll('tbody tr')).toHaveLength(1);   // the empty-state row
    });
    expect(loadWatchlist().properties).toEqual([]);
  });
});
