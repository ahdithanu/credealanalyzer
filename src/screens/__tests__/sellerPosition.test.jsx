/**
 * The seller's loan and my rent study, on a screen at last.
 *
 * Both modules were written, tested, and reachable from nothing: no form wrote
 * `deal.existingDebt` or `deal.rentStudy`, and no panel read either result.
 *
 * Neither feeds a return. The urgency is a fact about the counterparty and the
 * lift is a fact about the upside, and folding either into the model's IRR
 * would be underwriting a phone call.
 */

import React from 'react';
import { describe, it, expect } from 'vitest';

import DealModel from '../DealModel';
import {
  renderScreen, withScreen, click, setValue, text, buttonsByText, assertNoImpossibleNumbers,
} from '../testing/renderScreen';
import { runModel } from '../../lib/finance';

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

/**
 * A balloon maturing inside a year, at a rate well under today's.
 *
 * At this balance the asset's NOI DOES support a refinance — 1.27x against the
 * 1.25x covenant, which an earlier version of this test assumed it would not.
 * The urgency is still high on maturity and the rate gap alone, which is the
 * more interesting case: a seller can be under real pressure without the deal
 * being unfinanceable.
 */
const BALLOON = {
  balance: 7_000_000, rate: 3.4, rateType: 'fixed',
  maturityDate: '2027-09-01', amortizationYears: 30,
};

/** The same balloon, large enough that the asset cannot carry a refinance. */
const UNREFINANCEABLE = { ...BALLOON, balance: 9_000_000 };

/** Long-dated fixed debt the asset carries comfortably. */
const LONG_FIXED = {
  balance: 5_000_000, rate: 4.1, rateType: 'fixed',
  maturityDate: '2034-01-01', amortizationYears: 30,
};

const STUDY = { inPlaceRent: 1200, marketRent: 1450 };

function form(deal = BASE) {
  const writes = [];
  const element = (
    <DealModel deal={deal} onChange={(n) => writes.push(n)} posture="form" onPosture={noop} />
  );
  return { element, writes };
}

function fieldControl(container, label) {
  const field = [...container.querySelectorAll('.field')]
    .find((f) => (f.querySelector('label')?.textContent ?? '').trim().startsWith(label));
  expect(field, `no field labelled "${label}"`).toBeTruthy();
  return field.querySelector('input, select');
}

function withSellerField(label, body, deal = BASE) {
  const { element, writes } = form(deal);
  const { container, unmount } = renderScreen(element);
  try {
    click(buttonsByText(container, /^Seller & upside$/)[0]);
    return body(fieldControl(container, label), writes, container);
  } finally {
    unmount();
  }
}

describe('the inputs write where the modules read', () => {
  it('nests the loan balance under existingDebt, not at the top level', () => {
    withSellerField('Existing loan balance', (input, writes) => {
      setValue(input, '7000000');
      expect(writes.at(-1).existingDebt).toEqual({ balance: 7_000_000 });
      // A value at the top level would be accepted and change nothing, which is
      // the worst kind of input bug: it looks like it worked.
      expect(writes.at(-1).balance).toBeUndefined();
    });
  });

  it('keeps the seller\'s rate apart from the deal\'s own', () => {
    withSellerField('Existing rate', (input, writes) => {
      setValue(input, '3.4');
      expect(writes.at(-1).existingDebt.rate).toBe(3.4);
      // Merging the two would let a seller's 3.4% coupon price our acquisition.
      expect(writes.at(-1).interestRate).toBe(6.5);
    });
  });

  it('takes a maturity date', () => {
    withSellerField('Maturity date', (input, writes) => {
      expect(input.type).toBe('date');
      setValue(input, '2027-09-01');
      expect(writes.at(-1).existingDebt.maturityDate).toBe('2027-09-01');
    });
  });

  it('takes the rate type, including "not known"', () => {
    withSellerField('Rate type', (select, writes) => {
      expect(select.value).toBe('');
      setValue(select, 'floating');
      expect(writes.at(-1).existingDebt.rateType).toBe('floating');
    });
  });

  it('takes the interest-only flag', () => {
    withSellerField('Interest only', (input, writes) => {
      expect(input.checked).toBe(false);
      click(input);
      expect(writes.at(-1).existingDebt.interestOnly).toBe(true);
    });
  });

  it('nests the rent study separately from the loan', () => {
    withSellerField('In-place rent / unit / mo', (input, writes) => {
      setValue(input, '1200');
      expect(writes.at(-1).rentStudy).toEqual({ inPlaceRent: 1200 });
      expect(writes.at(-1).existingDebt).toBeUndefined();
    });
  });

  it('drops an emptied record rather than leaving a bag of blanks', () => {
    // assessExistingDebt distinguishes "no loan terms supplied" from a loan
    // described with blanks, and URGENCY.UNKNOWN exists for exactly that.
    withSellerField('Existing loan balance', (input, writes) => {
      setValue(input, '');
      expect(writes.at(-1).existingDebt).toBeUndefined();
    }, { ...BASE, existingDebt: { balance: 7_000_000 } });
  });

  it('shows what is already stored', () => {
    withSellerField('Existing loan balance', (input) => {
      expect(input.value).toBe('7000000');
    }, { ...BASE, existingDebt: BALLOON });
  });

  it('keeps these out of the assumption ledger', () => {
    // The firm has a view on our vacancy rate, not on the seller's loan
    // balance, so a provenance column has nothing to say about either.
    withScreen(form().element, (c) => {
      click(buttonsByText(c, /^All assumptions$/)[0]);
      const labels = [...c.querySelectorAll('tbody tr')]
        .map((tr) => tr.querySelectorAll('td')[1]?.textContent.trim());
      expect(labels).not.toContain('Existing loan balance');
      expect(labels).not.toContain('In-place rent / unit / mo');
      expect(labels).not.toContain('Maturity date');
    });
  });
});

describe('the seller position panel', () => {
  it('reads "Not assessed" with no loan terms, never "no pressure"', () => {
    // "We did not look" and "we looked and the seller is comfortable" are
    // opposite conclusions.
    withScreen(form().element, (c) => {
      expect(text(c)).toContain('Seller position');
      expect(text(c)).toContain('Not assessed');
      expect(text(c)).not.toContain('No pressure');
      expect(text(c)).toMatch(/No loan terms supplied/);
    });
  });

  it('reports high urgency on a near balloon at a below-market rate', () => {
    withScreen(form({ ...BASE, existingDebt: BALLOON }).element, (c) => {
      expect(text(c)).toContain('High');
      // EVERY reason, not just the worst: a reader who sees one of two problems
      // makes a different call.
      expect(text(c)).toMatch(/Matures in \d+ month/);
      expect(text(c)).toMatch(/Rate gap 310 bps/);
      // This balance refinances at 1.27x, so no coverage warning belongs here.
      expect(text(c)).not.toMatch(/below the 1.25x covenant/);
      expect(text(c)).not.toMatch(/More equity does not fix/);
      assertNoImpossibleNumbers(c, 'seller position, balloon');
    });
  });

  it('warns when a refinance will not clear the covenant', () => {
    withScreen(form({ ...BASE, existingDebt: UNREFINANCEABLE }).element, (c) => {
      expect(text(c)).toContain('High');
      expect(text(c)).toMatch(/below the 1.25x covenant/);
      // The part a reader acts on: this is not an equity problem.
      expect(text(c)).toMatch(/More equity does\s*not fix that/);
      assertNoImpossibleNumbers(c, 'seller position, unrefinanceable');
    });
  });

  it('reports no pressure on long-dated fixed debt', () => {
    withScreen(form({ ...BASE, existingDebt: LONG_FIXED }).element, (c) => {
      expect(text(c)).toContain('No pressure');
      expect(text(c)).toMatch(/no reason to move/);
      expect(text(c)).not.toMatch(/More equity does not fix/);
    });
  });

  it('calls a free-and-clear asset what it is', () => {
    withScreen(form({ ...BASE, existingDebt: { balance: 0 } }).element, (c) => {
      expect(text(c)).toContain('Free and clear');
      expect(text(c)).toMatch(/candidate for seller financing/);
    });
  });
});

describe('the rent lift panel', () => {
  it('asks for the inputs rather than showing zeroes', () => {
    withScreen(form().element, (c) => {
      expect(text(c)).toContain('Rent lift');
      expect(text(c)).toMatch(/Key an in-place and a market rent/);
      assertNoImpossibleNumbers(c, 'rent lift, empty');
    });
  });

  it('prices the lift, net and gross', () => {
    withScreen(form({ ...BASE, rentStudy: STUDY }).element, (c) => {
      expect(text(c)).toContain('Lift / unit / mo');
      expect(text(c)).toContain('$250');
      expect(text(c)).toContain('Value created, net');
      expect(text(c)).toContain('Value created, gross');
      assertNoImpossibleNumbers(c, 'rent lift, priced');
    });
  });

  it('states how far the usual formula overstates it', () => {
    // The formula everyone quotes capitalises RENT, not NOI, so it overstates
    // the value created by the whole expense load. Reporting only the gross
    // figure is how a 42%-opex asset gets sold on a number far too high.
    withScreen(form({ ...BASE, rentStudy: STUDY }).element, (c) => {
      expect(text(c)).toMatch(/overstates the net by 42%/);
      expect(text(c)).toMatch(/capitalises rent rather than NOI/);
    });
  });

  it('says there is no lift when in-place is above market, rather than a negative one', () => {
    withScreen(form({ ...BASE, rentStudy: { inPlaceRent: 1500, marketRent: 1450 } }).element, (c) => {
      expect(text(c)).toMatch(/at or above market/);
      expect(text(c)).toMatch(/\$50 above market/);
      expect(text(c)).not.toContain('Value created, net');
    });
  });

  it('strikes the lift at the deal\'s own occupancy and says so', () => {
    withScreen(form({ ...BASE, rentStudy: STUDY }).element, (c) => {
      expect(text(c)).toMatch(/Struck at 94% occupancy/);
    });
  });
});

describe('neither changes the underwriting', () => {
  it('leaves the model identical', () => {
    // The guarantee that makes these safe to show beside the returns.
    const withBoth = { ...BASE, existingDebt: BALLOON, rentStudy: STUDY };
    expect(runModel(withBoth)).toEqual(runModel(BASE));
  });

  it('leaves every metric on the strip identical', () => {
    // The FIRST strip only. The rent lift panel renders a MetricStrip of its
    // own, so a bare `.strip .m .v` sweep compared eleven tiles against eight
    // and failed for the wrong reason.
    const read = (deal) => {
      const { element } = form(deal);
      return withScreen(element, (c) => {
        const strip = c.querySelector('.strip');
        return [...strip.querySelectorAll('.m .v')].map((v) => v.textContent);
      });
    };
    expect(read({ ...BASE, existingDebt: BALLOON, rentStudy: STUDY })).toEqual(read(BASE));
  });
});
