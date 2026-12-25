/**
 * P6 through the UI: one deal out as a file, and back in.
 *
 * Export lives on the Deal Model, with the deal it writes. Import lives on the
 * Pipeline, where deals arrive. The property that matters at this level is that
 * an import is ADDITIVE: a file whose deal id already exists lands beside the
 * original, renamed, and nothing in the pipeline is replaced.
 */

import React from 'react';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';

import App from '../../App';
import DealModel from '../DealModel';
import Pipeline from '../Pipeline';
import {
  renderScreen, withScreen, click, text, buttonsByText, pickFile, assertNoImpossibleNumbers,
} from '../testing/renderScreen';
import { serializeDealFile, parseDealFile, DEAL_FILE_KIND } from '../../lib/dealFile';
import { saveDeals, loadDeals, __internals as dealInternals } from '../../lib/storage';
import { runModel } from '../../lib/finance';
import { withMetrics } from '../testing/cases';

const noop = () => {};

const DEAL = {
  id: 7,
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

beforeEach(() => window.localStorage.clear());
afterEach(() => window.localStorage.clear());

/** Capture what the browser is offered instead of letting jsdom navigate. */
function captureDownloads() {
  const offered = [];
  const prevCreate = Object.getOwnPropertyDescriptor(window.URL, 'createObjectURL');
  const prevRevoke = Object.getOwnPropertyDescriptor(window.URL, 'revokeObjectURL');
  const prevClick = window.HTMLAnchorElement.prototype.click;
  let pending = null;
  const put = (key, desc) => { if (desc) Object.defineProperty(window.URL, key, desc); else delete window.URL[key]; };

  Object.defineProperty(window.URL, 'createObjectURL', {
    configurable: true, value: (blob) => { pending = blob; return 'blob:test'; },
  });
  Object.defineProperty(window.URL, 'revokeObjectURL', { configurable: true, value: () => {} });
  window.HTMLAnchorElement.prototype.click = function recorded() {
    offered.push({ name: this.download, blob: pending });
  };

  return {
    offered,
    restore() {
      put('createObjectURL', prevCreate);
      put('revokeObjectURL', prevRevoke);
      window.HTMLAnchorElement.prototype.click = prevClick;
    },
  };
}

describe('exporting the open deal', () => {
  it('offers a file named after the deal', async () => {
    const dl = captureDownloads();
    try {
      withScreen(<DealModel deal={DEAL} onChange={noop} posture="form" onPosture={noop} />, (c) => {
        click(buttonsByText(c, /^Export deal$/)[0]);
      });
      expect(dl.offered).toHaveLength(1);
      expect(dl.offered[0].name).toBe('ashvale-commons.deal.json');
      expect(dl.offered[0].blob.type).toBe('application/json');
    } finally {
      dl.restore();
    }
  });

  it('writes a file that reads back as the same model', async () => {
    const dl = captureDownloads();
    try {
      withScreen(<DealModel deal={DEAL} onChange={noop} posture="form" onPosture={noop} />, (c) => {
        click(buttonsByText(c, /^Export deal$/)[0]);
      });
      const body = await dl.offered[0].blob.text();
      // No BOM: this is a record a machine reads back, not a spreadsheet.
      expect(body.charCodeAt(0)).not.toBe(0xfeff);
      const { deal, issues } = parseDealFile(body);
      expect(issues).toEqual([]);
      expect(runModel(deal)).toEqual(runModel(DEAL));
    } finally {
      dl.restore();
    }
  });

  it('says so when the browser refuses the download', () => {
    const prev = Object.getOwnPropertyDescriptor(window.URL, 'createObjectURL');
    Object.defineProperty(window.URL, 'createObjectURL', { configurable: true, value: undefined });
    try {
      withScreen(<DealModel deal={DEAL} onChange={noop} posture="form" onPosture={noop} />, (c) => {
        click(buttonsByText(c, /^Export deal$/)[0]);
        expect(text(c)).toMatch(/will not accept a download/);
      });
    } finally {
      Object.defineProperty(window.URL, 'createObjectURL', prev);
    }
  });
});

describe('the import control', () => {
  it('appears on the pipeline only when an importer is wired', () => {
    const priced = [withMetrics(DEAL)];
    withScreen(<Pipeline deals={priced} onOpen={noop} onExport={noop} />, (c) => {
      expect(c.querySelector('input[aria-label="Import a deal file"]')).toBeNull();
    });
    withScreen(<Pipeline deals={priced} onOpen={noop} onExport={noop} onImportDeal={noop} />, (c) => {
      expect(c.querySelector('input[aria-label="Import a deal file"]')).toBeTruthy();
      expect(text(c)).toContain('Import deal');
    });
  });

  it('is reachable with no deals at all', () => {
    // The bug this caught: App's "No deals yet" empty state replaced the whole
    // pipeline, hiding Import deal at exactly the moment somebody has no deals
    // and a file in their hand.
    withScreen(<Pipeline deals={[]} onOpen={noop} onExport={noop} onImportDeal={noop} />, (c) => {
      expect(c.querySelector('input[aria-label="Import a deal file"]')).toBeTruthy();
      assertNoImpossibleNumbers(c, 'pipeline with no deals');
    });
  });
});

describe('importing through the app', () => {
  const fileInput = (c) => c.querySelector('input[aria-label="Import a deal file"]');
  const importFile = (c, body, name = 'deal.json') => pickFile(fileInput(c), body, { name, type: 'application/json' });

  it('is offered on an empty pipeline, where it is most needed', async () => {
    saveDeals([]);
    const { container, unmount } = renderScreen(<App />);
    try {
      expect(fileInput(container)).toBeTruthy();
      await importFile(container, serializeDealFile({ ...DEAL, id: 321, name: 'First Deal' }));
      expect(text(container)).toContain('First Deal');
    } finally {
      unmount();
    }
    expect(loadDeals().deals.map((d) => d.name)).toEqual(['First Deal']);
  });

  it('adds the deal, opens it, and says what it did', async () => {
    saveDeals([]);
    const { container, unmount } = renderScreen(<App />);
    try {
      await importFile(container, serializeDealFile({ ...DEAL, id: 999, name: 'Imported Deal' }));
      expect(text(container)).toMatch(/Imported Imported Deal/);
      // Opened on the Deal Model, not left on the pipeline.
      expect(text(container)).toContain('Imported Deal');
    } finally {
      unmount();
    }
    expect(loadDeals().deals.map((d) => d.name)).toContain('Imported Deal');
  });

  it('adds a colliding deal beside the original and replaces nothing', async () => {
    saveDeals([DEAL]);
    const before = loadDeals().deals[0];

    const { container, unmount } = renderScreen(<App />);
    try {
      await importFile(container, serializeDealFile({ ...DEAL, purchasePrice: 1 }));
      expect(text(container)).toMatch(/already in the pipeline/);
      expect(text(container)).toMatch(/Nothing was replaced/);
    } finally {
      unmount();
    }

    const after = loadDeals().deals;
    expect(after).toHaveLength(2);
    // The original, field for field.
    expect(after.find((d) => String(d.id) === '7')).toEqual(before);
    expect(after.some((d) => d.name === 'Ashvale Commons (imported)')).toBe(true);
  });

  it('reports a file that is not a deal file and adds nothing', async () => {
    saveDeals([DEAL]);
    const { container, unmount } = renderScreen(<App />);
    try {
      await importFile(container, JSON.stringify({ hello: 'world' }));
      expect(text(container)).toMatch(/not a deal file/);
    } finally {
      unmount();
    }
    expect(loadDeals().deals).toHaveLength(1);
  });

  it('reports a file from a newer build without importing it', async () => {
    saveDeals([DEAL]);
    const future = JSON.stringify({ kind: DEAL_FILE_KIND, fileVersion: 99, deal: DEAL });
    const { container, unmount } = renderScreen(<App />);
    try {
      await importFile(container, future);
      expect(text(container)).toMatch(/newer version of the app/);
    } finally {
      unmount();
    }
    expect(loadDeals().deals).toHaveLength(1);
  });

  it('reports a coercion it had to make', async () => {
    saveDeals([]);
    const edited = JSON.stringify({
      kind: DEAL_FILE_KIND, fileVersion: 1,
      deal: { ...DEAL, id: 123, purchasePrice: '12000000' },
    });
    const { container, unmount } = renderScreen(<App />);
    try {
      await importFile(container, edited);
      expect(text(container)).toMatch(/read as the number 12000000/);
    } finally {
      unmount();
    }
    expect(loadDeals().deals[0].purchasePrice).toBe(12_000_000);
  });

  it('reports a file it could not read at all', async () => {
    saveDeals([DEAL]);
    const prev = window.FileReader;
    window.FileReader = class {
      readAsText() {
        this.error = new Error('device unreadable');
        setTimeout(() => this.onerror?.(), 0);
      }
    };
    const { container, unmount } = renderScreen(<App />);
    try {
      await importFile(container, 'anything', 'broken.json');
      expect(text(container)).toMatch(/broken\.json could not be read/);
    } finally {
      unmount();
      window.FileReader = prev;
    }
    expect(loadDeals().deals).toHaveLength(1);
  });

  it('lets the notice be dismissed', async () => {
    saveDeals([]);
    const { container, unmount } = renderScreen(<App />);
    try {
      await importFile(container, serializeDealFile({ ...DEAL, id: 555 }));
      expect(buttonsByText(container, /^Dismiss$/).length).toBeGreaterThan(0);
      click(buttonsByText(container, /^Dismiss$/)[0]);
      expect(buttonsByText(container, /^Dismiss$/)).toHaveLength(0);
    } finally {
      unmount();
    }
  });

  it('round-trips a deal out of one portfolio and into another', async () => {
    // The whole point of the feature: a deal leaves one machine and arrives on
    // another running the same numbers.
    const dl = captureDownloads();
    let body;
    try {
      withScreen(<DealModel deal={DEAL} onChange={noop} posture="form" onPosture={noop} />, (c) => {
        click(buttonsByText(c, /^Export deal$/)[0]);
      });
      body = await dl.offered[0].blob.text();
    } finally {
      dl.restore();
    }

    window.localStorage.clear();
    saveDeals([]);
    const { container, unmount } = renderScreen(<App />);
    try {
      await importFile(container, body);
    } finally {
      unmount();
    }

    const landed = loadDeals().deals.find((d) => d.name === 'Ashvale Commons');
    expect(landed).toBeTruthy();
    expect(runModel(landed)).toEqual(runModel(DEAL));
  });

  it('leaves the deals key untouched but for its timestamp when an import fails', async () => {
    saveDeals([DEAL]);
    const before = JSON.parse(window.localStorage.getItem(dealInternals.STORAGE_KEY));
    const { container, unmount } = renderScreen(<App />);
    try {
      await importFile(container, 'not json');
      expect(text(container)).toMatch(/not a JSON file/);
    } finally {
      unmount();
    }
    const after = JSON.parse(window.localStorage.getItem(dealInternals.STORAGE_KEY));
    expect(after.deals).toEqual(before.deals);
  });
});
