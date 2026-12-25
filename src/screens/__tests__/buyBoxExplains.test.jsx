/**
 * The buy box explaining its own grade.
 *
 * Two facts that P4 produced and no surface read. `unmeasured` carries material
 * inputs that are absent from the deal record — revenue, today — which the box
 * does NOT test and which the engine nevertheless refuses to price without.
 * `hardFailures` survives the precedence reversal, where an unmeasured
 * criterion now outranks a hard failure: a deal that is both grades
 * "Incomplete", and without this the hard failure is visible only as one marked
 * row among twelve.
 */

import React from 'react';
import { describe, it, expect } from 'vitest';

import { BuyBoxDetail } from '../Pipeline';
import { withScreen, text } from '../testing/renderScreen';
import { screenDeal, BUY_BOX_FOOTNOTE } from '../../lib/buyBoxView';

/**
 * A strip centre priced past the box's $4M cap, with nothing keyed to measure
 * bay count or vintage, and no revenue. Hard failure AND unmeasured, which is
 * the combination the precedence reversal exists for.
 */
const outsideAndIncomplete = {
  id: 1,
  name: 'Overpriced Strip',
  propertyType: 'retail',
  constructionType: 'acquisition',
  location: 'Houston, TX',
  purchasePrice: 6_000_000,
  buildingSize: 18_000,
  holdPeriod: 5,
};

describe('the unmeasured material inputs', () => {
  it('names them, and says the box does not test them', () => {
    const screen = screenDeal(outsideAndIncomplete);
    expect(screen.unmeasured.length).toBeGreaterThan(0);

    withScreen(<BuyBoxDetail screen={screen} />, (c) => {
      expect(text(c)).toContain('Returns withheld');
      // Which input, and why it is unmeasured, not just that something is.
      expect(text(c)).toMatch(/revenue/i);
      expect(text(c)).toMatch(/never entered/i);
      // And the boundary: the box's verdict is not what this affects.
      expect(text(c)).toMatch(/the box does not test this, so the grade above stands/i);
      expect(text(c)).toMatch(/will not price the deal until it is entered/i);
    });
  });

  it('says nothing where every material input is present', () => {
    const measured = { ...outsideAndIncomplete, grossRevenue: 820_000 };
    const screen = screenDeal(measured);
    expect(screen.unmeasured).toEqual([]);
    withScreen(<BuyBoxDetail screen={screen} />, (c) => {
      expect(text(c)).not.toContain('Returns withheld');
    });
  });
});

describe('a deal that is both incomplete and outside the box', () => {
  it('grades Incomplete and names the hard failures beside it', () => {
    const screen = screenDeal(outsideAndIncomplete);
    expect(screen.verdict).toBe('incomplete');
    expect(screen.hardFailures.length).toBeGreaterThan(0);

    withScreen(<BuyBoxDetail screen={screen} />, (c) => {
      expect(text(c)).toContain('Also outside the box');
      expect(text(c)).toContain('Purchase price');
      // The reason for the grade, stated, so Incomplete is not read as a near miss.
      expect(text(c)).toMatch(/not because this is a near miss/i);
    });
  });

  it('does not repeat itself on a deal that is simply outside', () => {
    // A fully measured hard failure grades "Outside"; saying "also outside the
    // box" under it would be noise. The screen is hand-built here because
    // measuring every strip-centre criterion takes a whole rent roll, and the
    // behaviour under test belongs to the rendering, not to the screening.
    const screen = {
      boxName: 'Small-bay neighbourhood strip centre',
      verdict: 'fail',
      passed: 9, failed: 1, unknown: 0,
      hardFailures: [{ key: 'price', label: 'Purchase price', severity: 'hard', status: 'fail' }],
      unmeasured: [],
      results: [{
        key: 'price', label: 'Purchase price', severity: 'hard', status: 'fail',
        display: '$6,000,000', threshold: '$1,500,000 – $4,000,000', note: '',
      }],
      missing: [],
      notes: [],
    };
    withScreen(<BuyBoxDetail screen={screen} />, (c) => {
      expect(text(c)).not.toContain('Also outside the box');
      // The row itself still reports the failure.
      expect(text(c)).toContain('Purchase price');
      expect(text(c)).toContain('$6,000,000');
    });
  });

  it('renders a screen from an older shape without either field', () => {
    // `unmeasured` and `hardFailures` arrived with P4. A stored or hand-built
    // screen without them must not take the panel down.
    const screen = {
      boxName: 'Box', verdict: 'pass', passed: 1, failed: 0, unknown: 0,
      results: [{ key: 'a', label: 'A', severity: 'hard', status: 'pass', display: '1', threshold: '0 – 2' }],
      missing: [], notes: [],
    };
    withScreen(<BuyBoxDetail screen={screen} />, (c) => {
      expect(text(c)).not.toContain('Returns withheld');
      expect(text(c)).not.toContain('Also outside the box');
      expect(text(c)).toContain('Box');
    });
  });
});

describe('the footnote', () => {
  it('states the precedence rather than leaving it to be inferred', () => {
    expect(BUY_BOX_FOOTNOTE).toMatch(/OUTRANKS Outside/);
    expect(BUY_BOX_FOOTNOTE).toMatch(/a deal that is both reads Incomplete/);
    expect(BUY_BOX_FOOTNOTE).toMatch(/not a near miss/);
  });
});
