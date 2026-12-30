/**
 * LiveDocumentReview against a scripted api module. Documents and extraction
 * runs below are FIXTURES (lib/__tests__/fixtures/reviewFixtures.js); no model
 * is called and nothing reaches a network.
 */
import React from 'react';
import { vi } from 'vitest';
import { act } from 'react';
import { renderScreen, click, clickAsync, buttonsByText, text } from '../testing/renderScreen';
import { FIXTURE_DOCUMENT, FIXTURE_SCANNED, fixturePredictions } from '../../lib/__tests__/fixtures/reviewFixtures';

vi.mock('../../lib/api', async () => {
  const actual = await vi.importActual('../../lib/api');
  return {
    ...actual,
    api: {
      getDocument: vi.fn(),
      getLatestExtraction: vi.fn(),
      extractDocument: vi.fn(),
      saveExtractionReview: vi.fn(),
    },
  };
});

const { api, ApiError } = await import('../../lib/api');
const { default: LiveDocumentReview, runAbstainedText } = await import('../LiveDocumentReview');

const DEAL = { id: FIXTURE_DOCUMENT.dealId, name: 'Fixture deal', propertyType: 'office', buildingSize: 10000 };

const run = (over = {}) => ({
  id: 'run-1', documentId: FIXTURE_DOCUMENT.id, model: 'claude-opus-5-5', error: null,
  predictions: fixturePredictions(), unlocatedQuotes: [], review: null, reviewVersion: 0,
  createdAt: '2026-11-14T00:00:00Z', ...over,
});

const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

async function mount(props = {}) {
  const onApplyDeal = vi.fn();
  const view = renderScreen(
    <LiveDocumentReview dealId={DEAL.id} docId={FIXTURE_DOCUMENT.id} deal={DEAL} onApplyDeal={onApplyDeal} {...props} />,
  );
  await flush();
  return { ...view, onApplyDeal };
}

const btn = (c, re) => buttonsByText(c, re)[0];
const row = (c, name) => c.querySelector(`[data-field="${name}"]`);

beforeEach(() => {
  vi.clearAllMocks();
  api.getDocument.mockResolvedValue(FIXTURE_DOCUMENT);
  api.getLatestExtraction.mockResolvedValue(run());
  api.saveExtractionReview.mockImplementation(async (_d, _doc, _id, review, version) => ({ ...run(), review, reviewVersion: version + 1 }));
});
afterEach(() => { document.body.innerHTML = ''; });

test('a document never extracted says so, and offers a run, rather than an empty form', async () => {
  api.getLatestExtraction.mockResolvedValue(null);
  const { container } = await mount();
  expect(container.querySelector('[data-testid="never-extracted"]')).not.toBeNull();
  expect(btn(container, /^Run extraction$/)).toBeTruthy();
  expect(row(container, 'squareFeet')).toBeNull();
});

test('running extraction without a server key shows exactly that, and nothing else changes', async () => {
  api.getLatestExtraction.mockResolvedValue(null);
  api.extractDocument.mockRejectedValue(new ApiError(503, 'extraction_not_configured'));
  const { container } = await mount();
  await clickAsync(btn(container, /^Run extraction$/));
  expect(text(container.querySelector('[data-testid="run-error"]'))).toMatch(/not configured on this server/);
  expect(container.querySelector('[data-testid="never-extracted"]')).not.toBeNull();
});

test('a successful run replaces "never extracted" with the predictions for review', async () => {
  api.getLatestExtraction.mockResolvedValue(null);
  api.extractDocument.mockResolvedValue(run());
  const { container } = await mount();
  await clickAsync(btn(container, /^Run extraction$/));
  expect(container.querySelector('[data-testid="never-extracted"]')).toBeNull();
  expect(row(container, 'squareFeet')).not.toBeNull();
  expect(btn(container, /^Run again$/)).toBeTruthy();
});

test('a run the model refused is shown as a refusal, not as "nothing found"', async () => {
  api.getLatestExtraction.mockResolvedValue(run({ error: 'refusal:cyber', predictions: {} }));
  const { container } = await mount();
  expect(text(container.querySelector('[data-testid="run-abstained"]'))).toMatch(/declined to answer \(refusal:cyber\)/);
  expect(runAbstainedText(null)).toBeNull();
  expect(runAbstainedText('stop:max_tokens')).toMatch(/cut off/);
  expect(runAbstainedText('served-by:claude-opus-4-8')).toMatch(/different model/);
});

test('a scanned PDF offers no run', async () => {
  api.getDocument.mockResolvedValue(FIXTURE_SCANNED);
  api.getLatestExtraction.mockResolvedValue(null);
  const { container } = await mount();
  expect(btn(container, /^Run/)).toBeFalsy();
});

test('every decision is saved in order, each from the version the last save returned', async () => {
  const { container } = await mount();
  await clickAsync(btn(row(container, 'squareFeet'), /^Confirm$/));
  await clickAsync(btn(row(container, 'address'), /^Confirm$/));
  await flush();
  const calls = api.saveExtractionReview.mock.calls;
  expect(calls).toHaveLength(2);
  expect(calls[0][2]).toBe('run-1');
  expect(calls[0][4]).toBe(0);
  expect(calls[1][4]).toBe(1);
  expect(calls[1][3].squareFeet.status).toBe('confirmed');
  expect(calls[1][3].address.status).toBe('confirmed');
});

test('a save that loses to someone else stops further saves and says so', async () => {
  api.saveExtractionReview.mockRejectedValueOnce(new ApiError(409, 'review_version_conflict'));
  const { container } = await mount();
  await clickAsync(btn(row(container, 'squareFeet'), /^Confirm$/));
  await flush();
  expect(text(container.querySelector('[data-testid="save-error"]'))).toMatch(/Someone else saved/);
  await clickAsync(btn(row(container, 'address'), /^Confirm$/));
  await flush();
  expect(api.saveExtractionReview).toHaveBeenCalledTimes(1);
});

test('apply saves the review first, then patches the deal with confirmed values only', async () => {
  const { container, onApplyDeal } = await mount();
  await clickAsync(btn(row(container, 'squareFeet'), /^Confirm$/));
  await flush();
  await clickAsync(btn(container, /^Apply \d+ reviewed value/));
  await flush();
  expect(onApplyDeal).toHaveBeenCalledTimes(1);
  const next = onApplyDeal.mock.calls[0][0];
  expect(next.id).toBe(DEAL.id);
  expect(next.buildingSize).toBe(12400);
  // Unconfirmed predictions never reach the deal.
  expect(next.purchasePrice).toBeUndefined();
  expect(text(container.querySelector('[data-testid="apply-result"]'))).toMatch(/buildingSize/);
});

test('if the review cannot be saved, nothing is applied', async () => {
  const { container, onApplyDeal } = await mount();
  await clickAsync(btn(row(container, 'squareFeet'), /^Confirm$/));
  await flush();
  api.saveExtractionReview.mockRejectedValue(new ApiError(500, 'internal'));
  await clickAsync(btn(container, /^Apply \d+ reviewed value/));
  await flush();
  expect(onApplyDeal).not.toHaveBeenCalled();
  expect(text(container.querySelector('[data-testid="apply-refused"]'))).toMatch(/could not be saved/);
});

test('values are never applied to a deal other than the document\'s own', async () => {
  const { container, onApplyDeal } = await mount({ deal: { ...DEAL, id: 'another-deal' } });
  await clickAsync(btn(row(container, 'squareFeet'), /^Confirm$/));
  await flush();
  await clickAsync(btn(container, /^Apply \d+ reviewed value/));
  await flush();
  expect(onApplyDeal).not.toHaveBeenCalled();
  expect(text(container.querySelector('[data-testid="apply-refused"]'))).toMatch(/not open/);
});

test('a saved review is restored when the run is reopened', async () => {
  const review = { squareFeet: { status: 'confirmed', value: 12400, original: 12400, origin: 'extracted' } };
  api.getLatestExtraction.mockResolvedValue(run({ review, reviewVersion: 3 }));
  const { container } = await mount();
  await clickAsync(btn(row(container, 'address'), /^Confirm$/));
  await flush();
  const [, , , saved, version] = api.saveExtractionReview.mock.calls[0];
  expect(version).toBe(3);
  expect(saved.squareFeet.status).toBe('confirmed');
});
