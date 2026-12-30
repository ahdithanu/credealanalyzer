import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  loadWatchlist, saveWatchlist, clearWatchlist, watchlistStorageStatus,
  __internals as watchlistInternals,
} from '../watchlistStore.js';
import { loadDeals, saveDeals, __internals as dealInternals } from '../storage.js';
import { EVIDENCE, REVIEW, EVENT, evidenceState, currentMaturity } from '../watchlist.js';

const { STORAGE_KEY } = watchlistInternals;

beforeEach(() => window.localStorage.clear());
afterEach(() => window.localStorage.clear());

const property = (over = {}) => ({
  id: 'parcel:010-000100-00',
  address: '100 Synthetic Ave',
  state: 'OH',
  county: 'Franklin',
  parcelId: '010-000100-00',
  unitCount: 48,
  ownerOfRecord: 'Synthetic Holdings LLC',
  dealId: null,
  loans: [{
    id: 'doc:doc-0001',
    lender: 'Example Bank NA',
    originationDate: '2019-03-14',
    maturityDate: '2027-06-24',
    recordedDocumentNumber: 'DOC-0001',
    evidence: { sourceLink: 'https://recorder.example.gov/doc/DOC-0001', dateChecked: '2026-12-20' },
    reviewStatus: REVIEW.REVIEWING,
    history: [],
    conflictingDates: [],
  }],
  ...over,
});

describe('watchlistStore', () => {
  it('reports availability in a browser context', () => {
    expect(watchlistStorageStatus()).toBe('available');
  });

  it('survives a reload with its sources intact', () => {
    saveWatchlist([property()]);
    const { properties, error } = loadWatchlist();
    expect(error).toBeNull();
    expect(properties).toHaveLength(1);
    const loan = properties[0].loans[0];
    expect(loan.evidence.sourceLink).toBe('https://recorder.example.gov/doc/DOC-0001');
    expect(loan.evidence.dateChecked).toBe('2026-12-20');
    expect(loan.recordedDocumentNumber).toBe('DOC-0001');
    expect(evidenceState(loan).status).toBe(EVIDENCE.DOCUMENTED);
  });

  it('keeps the researcher\'s review status across a reload', () => {
    saveWatchlist([property()]);
    expect(loadWatchlist().properties[0].loans[0].reviewStatus).toBe(REVIEW.REVIEWING);
  });

  it('keeps sourced history across a reload', () => {
    const extended = property({
      loans: [{
        ...property().loans[0],
        history: [{
          type: EVENT.EXTENSION, recordedDate: '2026-11-02',
          newMaturityDate: '2029-03-01', sourceLink: 'https://recorder.example.gov/doc/EXT-1',
        }],
      }],
    });
    saveWatchlist([extended]);
    const loan = loadWatchlist().properties[0].loans[0];
    expect(loan.history).toHaveLength(1);
    const m = currentMaturity(loan);
    expect(m.date).toBe('2029-03-01');
    expect(m.priorMaturityDate).toBe('2027-06-24');
  });

  it('returns an empty list, not null, when nothing has been saved', () => {
    // Unlike deals there is no "seed the samples" state to express, and a
    // watchlist is never seeded: a sample lead is indistinguishable from a real
    // one once it is in the list.
    expect(loadWatchlist()).toEqual({ properties: [], error: null, migrated: false });
  });

  it('round-trips an empty list', () => {
    saveWatchlist([]);
    expect(loadWatchlist().properties).toEqual([]);
  });

  it('writes a schema version and a timestamp', () => {
    saveWatchlist([property()]);
    const raw = JSON.parse(window.localStorage.getItem(STORAGE_KEY));
    expect(raw.schemaVersion).toBe(watchlistInternals.SCHEMA_VERSION);
    expect(Date.parse(raw.savedAt)).not.toBeNaN();
  });

  it('never stores a derived status', () => {
    // A stored "documented" would come back documented after the rule for
    // documented had changed. The statuses are derived on read, every read.
    saveWatchlist([property({
      loans: [{ ...property().loans[0], evidenceStatus: EVIDENCE.DOCUMENTED, bucket: 'due-6m', active: true }],
    })]);
    const raw = JSON.parse(window.localStorage.getItem(STORAGE_KEY));
    expect(raw.properties[0].loans[0]).not.toHaveProperty('evidenceStatus');
    expect(raw.properties[0].loans[0]).not.toHaveProperty('bucket');
    expect(raw.properties[0].loans[0]).not.toHaveProperty('active');
  });

  it('preserves a corrupt payload instead of destroying it', () => {
    window.localStorage.setItem(STORAGE_KEY, '{not json');
    expect(loadWatchlist()).toMatchObject({ properties: [], error: 'corrupt' });
    const kept = Object.keys(window.localStorage).find((k) => k.startsWith(`${STORAGE_KEY}:corrupt:`));
    expect(window.localStorage.getItem(kept)).toBe('{not json');
  });

  it('reads a payload of the wrong shape as corrupt rather than throwing', () => {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ properties: 'nope' }));
    expect(loadWatchlist().error).toBe('corrupt');
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify([1, 2, 3]));
    expect(loadWatchlist().error).toBe('corrupt');
  });

  it('drops a record that is not a property without losing the rest', () => {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify({
      schemaVersion: 1, properties: [null, { nope: true }, property()],
    }));
    expect(loadWatchlist().properties).toHaveLength(1);
  });

  it('repairs a loan whose evidence or history is the wrong type', () => {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify({
      schemaVersion: 1,
      properties: [{ ...property(), loans: [{ id: 'x', lender: 'L', evidence: 'oops', history: null }] }],
    }));
    const loan = loadWatchlist().properties[0].loans[0];
    expect(loan.evidence).toEqual({});
    expect(loan.history).toEqual([]);
    expect(evidenceState(loan).status).toBe(EVIDENCE.NONE);
  });

  it('clears only itself', () => {
    saveDeals([{ id: 1, name: 'Keep me' }]);
    saveWatchlist([property()]);
    clearWatchlist();
    expect(loadWatchlist().properties).toEqual([]);
    expect(loadDeals().deals.map((d) => d.name)).toEqual(['Keep me']);
  });
});

describe('the watchlist does not touch underwriting', () => {
  it('uses a different storage key from deals', () => {
    expect(watchlistInternals.STORAGE_KEY).not.toBe(dealInternals.STORAGE_KEY);
  });

  it('leaves saved deals byte-identical', () => {
    // The acceptance condition stated outright: watchlist work changes no saved
    // deal and no underwriting result.
    saveDeals([{ id: 1, name: 'Ashvale', propertyType: 'multifamily', purchasePrice: 12_000_000 }]);
    const before = window.localStorage.getItem(dealInternals.STORAGE_KEY);

    saveWatchlist([property()]);
    saveWatchlist([property(), property({ id: 'p2', parcelId: 'other' })]);
    loadWatchlist();
    clearWatchlist();

    expect(window.localStorage.getItem(dealInternals.STORAGE_KEY)).toBe(before);
    expect(loadDeals().deals[0].name).toBe('Ashvale');
  });

  it('is unaffected by the deals store being cleared', () => {
    saveWatchlist([property()]);
    window.localStorage.removeItem(dealInternals.STORAGE_KEY);
    expect(loadWatchlist().properties).toHaveLength(1);
  });
});

describe('when the browser refuses to store anything', () => {
  it('reports unavailable rather than throwing', () => {
    const real = Object.getOwnPropertyDescriptor(window, 'localStorage');
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      get() { throw new Error('blocked by policy'); },
    });
    try {
      expect(watchlistStorageStatus()).toBe('unavailable');
      expect(loadWatchlist()).toEqual({ properties: [], error: 'unavailable', migrated: false });
      expect(saveWatchlist([property()])).toEqual({ ok: false, error: 'unavailable' });
      expect(clearWatchlist()).toBe(false);
    } finally {
      Object.defineProperty(window, 'localStorage', real);
    }
  });

  it('tells a full store from one that was never given room', () => {
    // jsdom's Storage does not honour an own-property override of setItem, so
    // the whole facility is swapped for a stub that refuses writes.
    const quotaStore = (length) => ({
      length,
      getItem: () => null,
      removeItem: () => {},
      setItem: () => { const e = new Error('full'); e.name = 'QuotaExceededError'; throw e; },
    });

    // Nothing stored at all: the store never had quota (private browsing).
    withStorage(quotaStore(0), () => {
      expect(saveWatchlist([property()])).toEqual({ ok: false, error: 'unavailable' });
    });

    // Holds keys and refuses one more: full, and the fix is to delete rows.
    withStorage(quotaStore(3), () => {
      expect(saveWatchlist([property()])).toEqual({ ok: false, error: 'quota' });
    });
  });

  it('reports a non-quota write failure as its own thing', () => {
    withStorage({
      length: 1,
      getItem: () => null,
      removeItem: () => {},
      setItem: () => { throw new Error('disk on fire'); },
    }, () => {
      expect(saveWatchlist([property()])).toEqual({ ok: false, error: 'write-failed' });
    });
  });
});

/** Run `fn` with window.localStorage replaced, restoring it whatever happens. */
function withStorage(stub, fn) {
  const real = Object.getOwnPropertyDescriptor(window, 'localStorage');
  Object.defineProperty(window, 'localStorage', { configurable: true, value: stub });
  try {
    fn();
  } finally {
    Object.defineProperty(window, 'localStorage', real);
  }
}
