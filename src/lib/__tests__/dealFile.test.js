import { describe, it, expect } from 'vitest';
import {
  DEAL_FILE_VERSION, DEAL_FILE_KIND, SEVERITY,
  toDealFile, serializeDealFile, dealFileName, parseDealFile, importDeal,
} from '../dealFile.js';
import { runModel, calculateMetrics } from '../finance.js';

const DEAL = {
  id: 7,
  name: 'Ashvale Commons',
  stage: 'Screening',
  owner: 'Rivera',
  program: '—',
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
  propertyTaxAnnual: 337_200,
  reassessOnSale: false,
  assumptions: { rentGrowth: 0.035, inPlaceRevenue: 1_850_000 },
  waterfall: null,
};

const roundTrip = (deal) => parseDealFile(serializeDealFile(deal));

describe('the envelope', () => {
  it('says what it is and what wrote it', () => {
    const file = toDealFile(DEAL);
    expect(file.kind).toBe(DEAL_FILE_KIND);
    expect(file.fileVersion).toBe(DEAL_FILE_VERSION);
    expect(Date.parse(file.exportedAt)).not.toBeNaN();
  });

  it('never writes derived values', () => {
    // Same rule as storage.js, for a stronger reason: a file outlives a
    // localStorage key, so a cached figure in one survives far more engine
    // corrections.
    const withDerived = { ...DEAL, metrics: calculateMetrics(DEAL), model: runModel(DEAL) };
    const file = toDealFile(withDerived);
    expect(file.deal).not.toHaveProperty('metrics');
    expect(file.deal).not.toHaveProperty('model');
    expect(serializeDealFile(withDerived)).not.toContain('leveredIRR');
  });

  it('states a missing promote structure as null rather than omitting it', () => {
    const { waterfall, ...noKey } = DEAL;
    expect(toDealFile(noKey).deal.waterfall).toBeNull();
    expect(toDealFile({ ...DEAL, waterfall: 'nonsense' }).deal.waterfall).toBeNull();
  });

  it('keeps a real promote structure', () => {
    const wf = { prefRate: 0.08, tiers: [{ irrHurdle: 0.15, gpShare: 0.2 }] };
    expect(toDealFile({ ...DEAL, waterfall: wf }).deal.waterfall).toEqual(wf);
  });

  it('is pretty-printed, because people read and edit these by hand', () => {
    const text = serializeDealFile(DEAL);
    expect(text).toContain('\n  "kind"');
    expect(text.endsWith('\n')).toBe(true);
  });
});

describe('dealFileName', () => {
  it('names the file after the deal', () => {
    expect(dealFileName(DEAL)).toBe('ashvale-commons.deal.json');
  });

  it('survives a name with punctuation, and an absent one', () => {
    expect(dealFileName({ name: '100 "The Oaks", Phase 2' })).toBe('100-the-oaks-phase-2.deal.json');
    expect(dealFileName({ name: '   ' })).toBe('deal.deal.json');
    expect(dealFileName({})).toBe('deal.deal.json');
  });
});

describe('the round trip', () => {
  it('returns a deal the engine runs identically', () => {
    const { deal, issues } = roundTrip(DEAL);
    expect(issues).toEqual([]);
    // Not "similar": the whole model, which is the only claim worth making.
    expect(runModel(deal)).toEqual(runModel(DEAL));
  });

  it('keeps the fields that have no firm default and are easily lost', () => {
    const { deal } = roundTrip(DEAL);
    expect(deal.propertyTaxAnnual).toBe(337_200);
    expect(deal.reassessOnSale).toBe(false);
    expect(deal.assumptions).toEqual({ rentGrowth: 0.035, inPlaceRevenue: 1_850_000 });
  });

  it('round-trips a deal carrying a rent roll untouched', () => {
    const withRoll = {
      ...DEAL,
      rentRoll: [{ unit: '101', tenant: 'Smith, Jones & Co', rent: 1450, sf: 900 }],
    };
    const { deal, issues } = roundTrip(withRoll);
    expect(issues).toEqual([]);
    expect(deal.rentRoll).toEqual(withRoll.rentRoll);
  });

  it('round-trips a deal that the engine cannot model', () => {
    const blank = { id: 1, name: 'Nothing keyed', propertyType: 'multifamily' };
    const { deal, issues } = roundTrip(blank);
    expect(issues).toEqual([]);
    expect(runModel(deal).incomplete).toBe(runModel(blank).incomplete);
  });
});

describe('files it refuses', () => {
  const reason = (text) => parseDealFile(text).issues[0].reason;

  it('refuses something that is not JSON', () => {
    expect(reason('not json at all')).toMatch(/not a JSON file/);
    expect(parseDealFile('not json').deal).toBeNull();
  });

  it('refuses JSON that is not a deal file', () => {
    expect(reason('[1,2,3]')).toMatch(/does not contain a deal/);
    expect(reason('{"hello":"world"}')).toMatch(/not a deal file/);
  });

  it('names the kind it found, so a wrong file is obvious', () => {
    expect(reason('{"kind":"something/else"}')).toContain('"something/else"');
  });

  it('refuses a file from a newer build rather than guessing at it', () => {
    const future = JSON.stringify({ kind: DEAL_FILE_KIND, fileVersion: DEAL_FILE_VERSION + 1, deal: DEAL });
    expect(reason(future)).toMatch(/newer version of the app/);
    expect(parseDealFile(future).deal).toBeNull();
  });

  it('accepts a file from an older build', () => {
    const old = JSON.stringify({ kind: DEAL_FILE_KIND, fileVersion: 0, deal: DEAL });
    expect(parseDealFile(old).deal).toBeTruthy();
  });

  it('refuses an envelope with no deal in it', () => {
    expect(reason(JSON.stringify({ kind: DEAL_FILE_KIND, fileVersion: 1 }))).toMatch(/no deal in it/);
    expect(reason(JSON.stringify({ kind: DEAL_FILE_KIND, fileVersion: 1, deal: [] }))).toMatch(/no deal in it/);
  });

  it('reports the file version and export time it read', () => {
    const { meta } = roundTrip(DEAL);
    expect(meta.fileVersion).toBe(DEAL_FILE_VERSION);
    expect(Date.parse(meta.exportedAt)).not.toBeNaN();
  });
});

describe('types a hand-edited file gets wrong', () => {
  const edited = (dealPatch) => parseDealFile(JSON.stringify({
    kind: DEAL_FILE_KIND, fileVersion: 1, deal: { ...DEAL, ...dealPatch },
  }));

  it('reads a quoted number as a number, and says it did', () => {
    // Left as a string this reaches the engine where `+` concatenates, and the
    // arithmetic goes wrong a long way from the cause.
    const { deal, issues } = edited({ purchasePrice: '12000000' });
    expect(deal.purchasePrice).toBe(12_000_000);
    const issue = issues.find((i) => i.field === 'purchasePrice');
    expect(issue.severity).toBe(SEVERITY.WARNING);
    expect(issue.reason).toMatch(/read as the number 12000000/);
  });

  it('coerces inside assumptions and names the path', () => {
    const { deal, issues } = edited({ assumptions: { rentGrowth: '0.035' } });
    expect(deal.assumptions.rentGrowth).toBe(0.035);
    expect(issues.find((i) => i.field === 'assumptions.rentGrowth')).toBeTruthy();
  });

  it('reads a quoted boolean as a boolean', () => {
    const { deal, issues } = edited({ reassessOnSale: 'false' });
    expect(deal.reassessOnSale).toBe(false);
    expect(issues.find((i) => i.field === 'reassessOnSale').reason).toMatch(/read as a boolean/);
  });

  it('leaves text fields alone even when they look numeric', () => {
    // A numeric-looking id is a legitimate identity, not a mistyped figure;
    // coercing it would silently re-identify the deal.
    const { deal, issues } = edited({ id: '7', name: '2024', location: '77002' });
    expect(deal.id).toBe('7');
    expect(deal.name).toBe('2024');
    expect(deal.location).toBe('77002');
    expect(issues.filter((i) => ['id', 'name', 'location'].includes(i.field))).toEqual([]);
  });

  it('leaves a rent roll untouched', () => {
    // Guessing at the types inside somebody's rent roll is how a tenant name
    // becomes a number.
    const { deal, issues } = edited({ rentRoll: [{ unit: '101', tenant: '2024', rent: '1450' }] });
    expect(deal.rentRoll).toEqual([{ unit: '101', tenant: '2024', rent: '1450' }]);
    expect(issues.filter((i) => String(i.field ?? '').startsWith('rentRoll'))).toEqual([]);
  });

  it('drops derived values found in a file and says so', () => {
    const { deal, issues } = edited({ metrics: { noi: 999 }, model: { months: [] } });
    expect(deal).not.toHaveProperty('metrics');
    expect(deal).not.toHaveProperty('model');
    expect(issues.filter((i) => ['metrics', 'model'].includes(i.field))).toHaveLength(2);
  });

  it('warns about a missing id or name without refusing the deal', () => {
    const { id, name, ...bare } = DEAL;
    const { deal, issues } = parseDealFile(JSON.stringify({
      kind: DEAL_FILE_KIND, fileVersion: 1, deal: bare,
    }));
    expect(deal).toBeTruthy();
    expect(issues.map((i) => i.field).sort()).toEqual(['id', 'name']);
    expect(issues.every((i) => i.severity === SEVERITY.WARNING)).toBe(true);
  });

  it('leaves a clean file with no issues at all', () => {
    expect(roundTrip(DEAL).issues).toEqual([]);
  });
});

describe('importDeal never overwrites', () => {
  const existing = [
    { id: 7, name: 'Ashvale Commons', propertyType: 'multifamily' },
    { id: 8, name: 'Other deal', propertyType: 'retail' },
  ];

  it('keeps the id and the name where nothing collides', () => {
    // A file moved between two of your own machines should not acquire a suffix.
    const out = importDeal(existing, { id: 99, name: 'Fresh Deal' });
    expect(out.renamed).toBe(false);
    expect(out.deals).toHaveLength(3);
    expect(out.imported).toMatchObject({ id: 99, name: 'Fresh Deal' });
  });

  it('adds a colliding deal beside the original instead of replacing it', () => {
    const out = importDeal(existing, { id: 7, name: 'Ashvale Commons', purchasePrice: 1 });
    expect(out.deals).toHaveLength(3);
    // The original is untouched, field for field.
    expect(out.deals.find((d) => d.id === 7)).toEqual(existing[0]);
    expect(out.renamed).toBe(true);
    expect(out.imported.name).toBe('Ashvale Commons (imported)');
    expect(String(out.imported.id)).not.toBe('7');
    expect(out.collidedWith).toEqual(existing[0]);
  });

  it('treats a numeric and a string id as the same identity', () => {
    // Two people working from the same seeded sample portfolio have the same
    // ids for different work, and `7 !== '7'` would let one overwrite the other.
    const out = importDeal(existing, { id: '7', name: 'Ashvale Commons' });
    expect(out.renamed).toBe(true);
    expect(out.deals).toHaveLength(3);
  });

  it('assigns an id where the file has none', () => {
    for (const id of [undefined, null, '']) {
      const out = importDeal(existing, { id, name: 'Nameless' });
      expect(out.imported.id).toBeTruthy();
      expect(out.renamed).toBe(false);     // no collision, so no suffix
      expect(out.deals).toHaveLength(3);
    }
  });

  it('finds a free id when the assigned one is also taken', () => {
    const clash = [{ id: 1000, name: 'A' }, { id: 1001, name: 'B' }, { id: 7, name: 'C' }];
    const out = importDeal(clash, { id: 7, name: 'C' }, { now: () => 1000 });
    expect(String(out.imported.id)).toBe('1002');
  });

  it('does not mutate the portfolio it was given', () => {
    const snapshot = JSON.stringify(existing);
    importDeal(existing, { id: 7, name: 'Ashvale Commons' });
    expect(JSON.stringify(existing)).toBe(snapshot);
  });

  it('names an unnamed colliding deal rather than producing "undefined (imported)"', () => {
    const out = importDeal(existing, { id: 7 });
    expect(out.imported.name).toBe('Untitled deal (imported)');
  });

  it('imports into an empty portfolio', () => {
    const out = importDeal([], { id: 7, name: 'First' });
    expect(out.deals).toHaveLength(1);
    expect(out.renamed).toBe(false);
  });
});
