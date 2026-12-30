import { describe, it, expect } from 'vitest';
import { rentLift } from '../rentLift';

/**
 * The three worked examples are reproduced from the seminar distillation with
 * the answers it states, so a change to the formula shows up against figures
 * somebody published rather than against numbers chosen to make it pass.
 */
describe('the stated examples reproduce their stated answers', () => {
  it('#8 — 350 units, $400, 93% occupancy, 5% cap -> $31.2M', () => {
    const r = rentLift({ units: 350, monthlyRentIncrease: 400, occupancy: 0.93, capRate: 5 });
    expect(r.annualGrossGain).toBeCloseTo(1_562_400, 6);
    expect(r.grossValueCreated).toBeCloseTo(31_248_000, 6);
  });

  it('#9 — $400, 4 units, 6% cap -> $320,000', () => {
    // Quoted without an occupancy term, so it is the figure at full
    // occupancy. The default of 1 reproduces it exactly.
    const r = rentLift({ units: 4, monthlyRentIncrease: 400, capRate: 6 });
    expect(r.grossValueCreated).toBeCloseTo(320_000, 6);
  });

  it('#10 — Boca, 275 units, +$1,000/month, 6% cap -> about $55M', () => {
    const r = rentLift({ units: 275, monthlyRentIncrease: 1_000, capRate: 6 });
    expect(r.grossValueCreated).toBeCloseTo(55_000_000, 6);
  });
});

describe('the headline figure overstates, by the expense ratio', () => {
  const base = { units: 350, monthlyRentIncrease: 400, occupancy: 0.93, capRate: 5 };

  it('nets the gain down by the ratio', () => {
    // finance.js models operating expense as a share of gross revenue, so a
    // dollar of new rent brings `ratio` cents of new expense with it.
    const r = rentLift({ ...base, operatingExpenseRatio: 32 });
    expect(r.annualNetGain).toBeCloseTo(1_562_400 * 0.68, 6);
    expect(r.netValueCreated).toBeCloseTo((1_562_400 * 0.68) / 0.05, 6);
  });

  it('reports the overstatement as the ratio itself', () => {
    expect(rentLift({ ...base, operatingExpenseRatio: 32 }).overstatementPct).toBeCloseTo(32, 10);
    expect(rentLift({ ...base, operatingExpenseRatio: 18.4 }).overstatementPct).toBeCloseTo(18.4, 10);
  });

  it('is a third of the headline at the multifamily house default', () => {
    const r = rentLift({ ...base, operatingExpenseRatio: 32 });
    expect(r.grossValueCreated - r.netValueCreated).toBeGreaterThan(9_000_000);
  });

  it('says so, rather than leaving the reader to notice', () => {
    expect(rentLift({ ...base, operatingExpenseRatio: 32 }).reasons.join(' '))
      .toMatch(/overstates the value created by 32%/);
  });

  it('withholds the net figure when no ratio is given, and calls the gross an upper bound', () => {
    const r = rentLift(base);
    expect(r.netValueCreated).toBeNull();
    expect(r.overstatementPct).toBeNull();
    expect(r.reasons.join(' ')).toMatch(/upper bound/);
  });

  it('refuses a ratio of 100% or more rather than reporting a non-positive gain', () => {
    expect(rentLift({ ...base, operatingExpenseRatio: 100 }).netValueCreated).toBeNull();
  });
});

describe('occupancy separates a realised gain from a potential one', () => {
  it('scales the gain by it', () => {
    const full = rentLift({ units: 100, monthlyRentIncrease: 100, capRate: 6 });
    const part = rentLift({ units: 100, monthlyRentIncrease: 100, occupancy: 0.5, capRate: 6 });
    expect(part.grossValueCreated).toBeCloseTo(full.grossValueCreated / 2, 6);
  });

  it('says vacant units pay no increase', () => {
    expect(rentLift({ units: 100, monthlyRentIncrease: 100, occupancy: 0.8, capRate: 6 }).reasons.join(' '))
      .toMatch(/80% occupancy/);
  });

  it('clamps a nonsense occupancy rather than inventing value', () => {
    const over = rentLift({ units: 10, monthlyRentIncrease: 100, occupancy: 1.4, capRate: 6 });
    const full = rentLift({ units: 10, monthlyRentIncrease: 100, occupancy: 1, capRate: 6 });
    expect(over.grossValueCreated).toBe(full.grossValueCreated);
  });
});

describe('deriving the lift from in-place and market rent', () => {
  it('takes the difference', () => {
    const r = rentLift({ units: 20, inPlaceRent: 1_300, marketRent: 1_500, capRate: 6 });
    expect(r.monthlyLiftPerUnit).toBe(200);
  });

  it('prefers a stated increase over a derived one', () => {
    // Somebody who has done the rent study has the better number.
    const r = rentLift({
      units: 20, monthlyRentIncrease: 150, inPlaceRent: 1_300, marketRent: 1_500, capRate: 6,
    });
    expect(r.monthlyLiftPerUnit).toBe(150);
  });

  it('flags in-place at market as no upside', () => {
    // The §3.4 review flag: in-place >= market means there is nothing to lift.
    const r = rentLift({ units: 20, inPlaceRent: 1_500, marketRent: 1_500, capRate: 6 });
    expect(r.hasUpside).toBe(false);
    expect(r.grossValueCreated).toBeNull();
    expect(r.reasons.join(' ')).toMatch(/at market: no rent-lift upside/);
  });

  it('treats in-place above market as renewal risk, not negative value', () => {
    // A rent roll ahead of the market is not a write-down; it is a roll that
    // will not renew at today's rents. Capitalising a negative lift would
    // report a loss the asset has not taken.
    const r = rentLift({ units: 20, inPlaceRent: 1_600, marketRent: 1_500, capRate: 6 });
    expect(r.hasUpside).toBe(false);
    expect(r.netValueCreated).toBeNull();
    expect(r.reasons.join(' ')).toMatch(/\$100 above market.*renewal risk/);
  });
});

describe('missing inputs are withheld, never defaulted', () => {
  it.each([
    ['no units', { monthlyRentIncrease: 400, capRate: 6 }],
    ['zero units', { units: 0, monthlyRentIncrease: 400, capRate: 6 }],
  ])('%s returns nothing and says why', (_label, opts) => {
    const r = rentLift(opts);
    expect(r.grossValueCreated).toBeNull();
    expect(r.reasons.join(' ')).toMatch(/unit count/i);
  });

  it('with no lift and no rents to derive one from, says exactly that', () => {
    expect(rentLift({ units: 20, capRate: 6 }).reasons.join(' '))
      .toMatch(/no in-place and market pair/);
  });

  it('keeps the income gain when the cap rate is missing', () => {
    // The gain is known; only the capitalisation is not. Reporting null for
    // both would throw away a measured number.
    const r = rentLift({ units: 20, monthlyRentIncrease: 200 });
    expect(r.hasUpside).toBe(true);
    expect(r.monthlyLiftPerUnit).toBe(200);
    expect(r.grossValueCreated).toBeNull();
    expect(r.reasons.join(' ')).toMatch(/cannot be capitalised/);
  });

  it('refuses a zero cap rate rather than dividing by it', () => {
    expect(rentLift({ units: 20, monthlyRentIncrease: 200, capRate: 0 }).grossValueCreated).toBeNull();
  });
});

describe('the cap rate is percent, like every rate on a deal record', () => {
  it('reads 6 as six percent, not as 600%', () => {
    // The convention this project already had a bug in once: finance.js takes
    // decimals internally and converts at every boundary. 4 units x $400 x 12
    // is $19,200; at a 6% cap that is $320,000, not $3,200.
    expect(rentLift({ units: 4, monthlyRentIncrease: 400, capRate: 6 }).grossValueCreated)
      .toBeCloseTo(320_000, 6);
  });
});
