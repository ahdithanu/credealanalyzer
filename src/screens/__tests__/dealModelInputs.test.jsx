/**
 * The inputs that had no boxes.
 *
 * Six engine fields were reachable only by editing a saved deal by hand:
 * `constructionMonths`, `leaseUpMonths`, `inPlaceRevenue`, `propertyTaxAnnual`,
 * `assessedValue` and `reassessOnSale` — plus `name`, which dealStore has
 * always persisted and which no screen ever offered, so a pipeline of seven
 * prospects read as seven rows called "Untitled deal".
 *
 * What is guarded here is that each box writes the key the ENGINE reads (some
 * are top-level, one group is under `assumptions`), that a blank box does not
 * read as a zero where the engine's default is something else, and that an
 * explicit `false` survives.
 */

import React from 'react';
import { describe, it, expect } from 'vitest';

import DealModel from '../DealModel';
import { renderScreen, withScreen, click, setValue, text, buttonsByText } from '../testing/renderScreen';
import { runModel } from '../../lib/finance';

const noop = () => {};

const BASE = {
  id: 1,
  name: 'Ashvale Commons',
  stage: 'Screening',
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

/** Render the form, with a recorder for whatever it writes back. */
function form(deal = BASE, over = {}) {
  const writes = [];
  const element = (
    <DealModel
      deal={deal}
      onChange={(next) => writes.push(next)}
      posture="form"
      onPosture={noop}
      {...over}
    />
  );
  return { element, writes };
}

/** The control under a field label, found by the label rather than by position. */
function fieldControl(container, label) {
  const field = [...container.querySelectorAll('.field')]
    .find((f) => (f.querySelector('label')?.textContent ?? '').trim().startsWith(label));
  expect(field, `no field labelled "${label}"`).toBeTruthy();
  return field.querySelector('input, select');
}

function openGroup(container, group) {
  click(buttonsByText(container, new RegExp(`^${group}$`))[0]);
}

/** Open a group and hand back the control for one of its fields. */
function withField(group, label, body, deal = BASE) {
  const { element, writes } = form(deal);
  const { container, unmount } = renderScreen(element);
  try {
    openGroup(container, group);
    return body(fieldControl(container, label), writes, container);
  } finally {
    unmount();
  }
}

describe('the deal name', () => {
  it('is editable and writes the key the pipeline reads', () => {
    withField('Site & program', 'Deal name', (input, writes) => {
      expect(input.value).toBe('Ashvale Commons');
      setValue(input, 'Ashvale Commons II');
      expect(writes.at(-1).name).toBe('Ashvale Commons II');
    });
  });

  it('shows an untitled deal as untitled rather than blank', () => {
    withField('Site & program', 'Deal name', (input) => {
      expect(input.value).toBe('Untitled deal');
    }, { ...BASE, name: 'Untitled deal' });
  });
});

describe('the timeline fields', () => {
  it('writes constructionMonths at the top level, where runModel reads it', () => {
    withField('Dev budget', 'Construction period', (input, writes) => {
      setValue(input, '18');
      expect(writes.at(-1).constructionMonths).toBe(18);
      expect(writes.at(-1).assumptions?.constructionMonths).toBeUndefined();
    });
  });

  it('writes leaseUpMonths at the top level', () => {
    withField('Revenue', 'Lease-up', (input, writes) => {
      setValue(input, '9');
      expect(writes.at(-1).leaseUpMonths).toBe(9);
    });
  });

  it('accepts a deliberate zero rather than treating it as blank', () => {
    withField('Revenue', 'Lease-up', (input, writes) => {
      setValue(input, '0');
      expect(writes.at(-1).leaseUpMonths).toBe(0);
    });
  });

  it('says what a blank box means instead of implying zero', () => {
    // The engine fills these from the construction type and the property type.
    // An empty number box reads as "unset" to everyone, and "unset" and "zero"
    // are different deals — one has no construction period at all.
    withField('Dev budget', 'Construction period', (input) => {
      expect(input.placeholder).toBe('construction type default');
    });
    withField('Revenue', 'Lease-up', (input) => {
      expect(input.placeholder).toBe('property type default');
    });
  });
});

describe('in-place revenue', () => {
  it('writes under assumptions, where the engine looks for it', () => {
    withField('Revenue', 'In-place revenue', (input, writes) => {
      setValue(input, '500000');
      expect(writes.at(-1).assumptions.inPlaceRevenue).toBe(500_000);
      expect(writes.at(-1).inPlaceRevenue).toBeUndefined();
    });
  });

  it('warns that blank is not zero for a stabilised acquisition', () => {
    // The engine defaults this to the FULL gross revenue when the works budget
    // is under the stabilised threshold. A blank box that meant zero would
    // underwrite a let building as empty.
    withField('Revenue', 'In-place revenue', (input) => {
      expect(input.placeholder).toBe('gross revenue when stabilised');
    });
    // And the claim the placeholder makes is true: with the box left blank this
    // acquisition underwrites real in-place income, not an empty building.
    const m = runModel(BASE);
    expect(m.timeline.mode).toBe('stabilised-acquisition');
    expect(m.operating.goingInNOI).toBeGreaterThan(0);
    expect(m.operating.goingInCapRate).toBeGreaterThan(0);
  });
});

describe('property tax', () => {
  it('offers the bill, the assessed value and the rate, in that order', () => {
    withScreen(form().element, (c) => {
      openGroup(c, 'OpEx');
      const labels = [...c.querySelectorAll('.field label')].map((l) => l.textContent.trim());
      const bill = labels.findIndex((l) => l.startsWith('Property tax bill'));
      const assessed = labels.findIndex((l) => l.startsWith('Assessed value'));
      const rate = labels.findIndex((l) => l.startsWith('Property tax rate'));
      expect(bill).toBeGreaterThan(-1);
      // The engine's order of authority: the bill wins, then the basis, then
      // the rate. The form states it in the same order.
      expect(bill).toBeLessThan(assessed);
      expect(assessed).toBeLessThan(rate);
    });
  });

  it('writes the bill in dollars, not as a rate', () => {
    withField('OpEx', 'Property tax bill', (input, writes) => {
      setValue(input, '337200');
      expect(writes.at(-1).propertyTaxAnnual).toBe(337_200);
    });
  });

  it('writes the assessed value', () => {
    withField('OpEx', 'Assessed value', (input, writes) => {
      setValue(input, '11000000');
      expect(writes.at(-1).assessedValue).toBe(11_000_000);
    });
  });

  it('says a blank bill falls back to the rate', () => {
    withField('OpEx', 'Property tax bill', (input) => {
      expect(input.placeholder).toBe('derive from rate');
    });
    withField('OpEx', 'Assessed value', (input) => {
      expect(input.placeholder).toBe('total project cost');
    });
  });
});

describe('reassess on sale', () => {
  it('defaults to on, matching the engine', () => {
    withField('OpEx', 'Reassess on sale', (input, _w, c) => {
      expect(input.checked).toBe(true);
      expect(text(c)).toContain('assessed at the price paid');
    });
  });

  it('writes an explicit false', () => {
    withField('OpEx', 'Reassess on sale', (input, writes) => {
      // One click only: jsdom runs the checkbox's activation behaviour, so
      // setting `checked` first and then clicking toggles it back to true and
      // the handler sees the opposite of what the test meant.
      expect(input.checked).toBe(true);
      click(input);
      expect(writes.at(-1).reassessOnSale).toBe(false);
    });
  });

  it('keeps an explicit false across a re-render', () => {
    // `deal.reassessOnSale || true` would discard it on every render, which is
    // why the control reads `?? default`.
    withField('OpEx', 'Reassess on sale', (input, _w, c) => {
      expect(input.checked).toBe(false);
      expect(text(c)).toContain('carries the existing assessment');
    }, { ...BASE, reassessOnSale: false });
  });

  it('warns only when no basis was supplied at all', () => {
    const warning = /upper bound/i;

    // Off with no bill and no assessed value: the engine strikes the rate on
    // the price, and the figure is a ceiling rather than the bill.
    withField('OpEx', 'Reassess on sale', (_i, _w, c) => {
      expect(text(c)).toMatch(warning);
    }, { ...BASE, reassessOnSale: false });

    // Off, but a bill was given — nothing is being inferred.
    withField('OpEx', 'Reassess on sale', (_i, _w, c) => {
      expect(text(c)).not.toMatch(warning);
    }, { ...BASE, reassessOnSale: false, propertyTaxAnnual: 310_000 });

    // Off, but an assessed value was given.
    withField('OpEx', 'Reassess on sale', (_i, _w, c) => {
      expect(text(c)).not.toMatch(warning);
    }, { ...BASE, reassessOnSale: false, assessedValue: 9_800_000 });

    // On, with nothing given: reassessment at the price IS the answer.
    withField('OpEx', 'Reassess on sale', (_i, _w, c) => {
      expect(text(c)).not.toMatch(warning);
    });
  });
});

describe('the effective expense ratio tile', () => {
  it('reports the ratio including tax, and names the tax', () => {
    withScreen(form().element, (c) => {
      expect(text(c)).toContain('Expense ratio, effective');
      // Both figures, so the keyed ratio cannot be mistaken for the whole load,
      // and the convention that produced it is named rather than assumed.
      expect(text(c)).toMatch(/keyed 42\.0% \(budgeted, adjusted for occupancy\)/);
      expect(text(c)).toMatch(/incl\. tax \$/);
    });
  });

  it('agrees with the engine', () => {
    const model = runModel(BASE);
    expect(model.operating.effectiveExpenseRatio).toBeGreaterThan(0.42);
    withScreen(form().element, (c) => {
      const shown = `${(model.operating.effectiveExpenseRatio * 100).toFixed(1)}%`;
      expect(text(c)).toContain(shown);
    });
  });

  it('says when the figure contains NO tax at all', () => {
    // A listing that quotes expenses with tax bundled inside them gets keyed
    // with `propertyTaxRate: 0`, because there is no other way to say it. The
    // tile used to report an effective ratio equal to the keyed ratio, to the
    // decimal, with no warning — a confident figure missing the single largest
    // operating cost an American apartment building carries.
    const noRate = { ...BASE, propertyTaxRate: 0 };
    expect(runModel(noRate).operating.propertyTaxStatus).toBe('unstated');
    withScreen(form(noRate).element, (c) => {
      expect(text(c)).toMatch(/NO TAX of any kind is in this figure/);
      expect(text(c)).toMatch(/no bill, no assessed value, no rate/);
    });
  });

  it('says when the keyed ratio is carrying the tax itself', () => {
    const inOpex = { ...BASE, propertyTaxInOpex: true };
    expect(runModel(inOpex).operating.propertyTaxStatus).toBe('in-opex');
    withScreen(form(inOpex).element, (c) => {
      expect(text(c)).toMatch(/tax is inside that ratio, not separated/);
      // And the opposite reading of the same tile: this IS the whole load.
      expect(text(c)).toMatch(/this figure IS the whole load/);
      expect(text(c)).not.toMatch(/incl\. tax/);
    });
  });

  it('names the opex convention the figure was struck on', () => {
    withScreen(form().element, (c) => {
      expect(text(c)).toMatch(/budgeted, adjusted for occupancy/);
    });
    const t12 = { ...BASE, assumptions: { inPlaceRevenue: 1_700_000 } };
    expect(runModel(t12).operating.opexBasis).toBe('actual');
    withScreen(form(t12).element, (c) => {
      expect(text(c)).toMatch(/actual, charged whole/);
    });
  });

  it('calls the figure an upper bound when the engine says the basis is unknown', () => {
    const noBasis = { ...BASE, reassessOnSale: false };
    expect(runModel(noBasis).operating.propertyTaxBasisUnknown).toBe(true);
    withScreen(form(noBasis).element, (c) => {
      expect(text(c)).toMatch(/struck on the price — upper bound/);
    });
  });

  it('does not call it a bound when a bill was supplied', () => {
    const billed = { ...BASE, reassessOnSale: false, propertyTaxAnnual: 310_000 };
    expect(runModel(billed).operating.propertyTaxBasisUnknown).toBe(false);
    withScreen(form(billed).element, (c) => {
      expect(text(c)).not.toMatch(/upper bound/);
      expect(text(c)).toMatch(/incl\. tax \$/);
    });
  });
});
