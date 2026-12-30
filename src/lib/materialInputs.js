/**
 * Which inputs a deal must carry before its returns mean anything.
 *
 * The bug this exists for: a deal whose revenue was never entered came back
 * with a yield on cost of -1.30%, a DSCR of -0.52x and an equity multiple of
 * 0.00x. Every one of those is arithmetic performed on a zero that stood in
 * for a number nobody supplied. They are not pessimistic estimates of a bad
 * deal; they are confident statements about a deal that has not been measured,
 * and a reader cannot tell them apart from the real thing.
 *
 * `runModel` destructures with defaults — `grossRevenue = 0` — so by the time
 * the engine sees the value, "never entered" and "entered as zero" are the
 * same number. This module looks at the RAW deal object, before that default
 * fires, which is the only place the distinction still exists.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * THE LIST IS SHORT ON PURPOSE.
 *
 * Adding an input here turns a number into "not measured" on every deal that
 * omits it, which is the right outcome and an expensive one: it moves deals out
 * of the comparable set. So the bar is narrow — every return figure must be
 * arithmetic on this input, such that without it the figures are not
 * conservative, they are meaningless.
 *
 * Revenue clears that bar. A cap rate does not: it has a defensible house
 * default, and a deal underwritten at the firm's exit cap is still a measured
 * deal. A unit count does not: the schedule runs without it.
 * ─────────────────────────────────────────────────────────────────────────────
 */

/** Why an input is not measured. `blank` and `impossible-zero` differ for the reader, not the maths. */
export const UNMEASURED = {
  BLANK: 'blank',
  IMPOSSIBLE_ZERO: 'impossible-zero',
  NOT_A_NUMBER: 'not-a-number',
};

export const MATERIAL_INPUTS = [
  {
    key: 'grossRevenue',
    label: 'Gross revenue',
    /**
     * Zero is not a reading. An income property with no potential revenue is
     * not a conservative case, it is a category error — and it is exactly what
     * a blank field collapses to, so accepting it would reinstate the bug for
     * anyone who types 0 instead of leaving it empty.
     */
    zeroIsImpossible: true,
    why: 'Yield on cost, DSCR and the equity multiple are all struck on income; '
      + 'without it they are arithmetic on a zero',
  },
];

/**
 * The material inputs this deal has not measured.
 *
 * `countImpossibleZero` is the layer boundary, and it is the reason this
 * function takes an option at all.
 *
 * At the SCREENING layer a zero typed into a revenue field means "I did not
 * have the rent roll". Nobody underwriting a 20-unit building believes it
 * grosses nothing; the zero is data entry, and treating it as measured is how
 * the original bug gets back in through the keyboard rather than through a
 * blank. So screening counts it: the default is true.
 *
 * At the ENGINE layer a zero is an instruction. `runModel` is a calculator and
 * has its own guards for a zero-revenue schedule — break-even is null rather
 * than 300% when reimbursement potential is the only denominator, and that
 * state is reachable only by passing a revenue of zero deliberately. Refusing
 * to model it would make those guards unreachable and their tests untestable,
 * which trades a real protection for a cosmetic one. So the engine passes
 * false and judges blanks alone.
 *
 * @param {Object} deal  the RAW deal record, before any defaulting
 * @param {Object} [opts]
 * @param {boolean} [opts.countImpossibleZero=true]
 * @returns {Array<{key:string,label:string,reason:string,why:string}>}
 */
export function unmeasuredInputs(deal = {}, { countImpossibleZero = true } = {}) {
  const out = [];
  for (const input of MATERIAL_INPUTS) {
    const raw = deal?.[input.key];
    let reason = null;

    if (raw === undefined || raw === null || raw === '') {
      reason = UNMEASURED.BLANK;
    } else {
      const n = typeof raw === 'number' ? raw : Number(raw);
      if (!Number.isFinite(n)) reason = UNMEASURED.NOT_A_NUMBER;
      else if (n === 0 && input.zeroIsImpossible && countImpossibleZero) reason = UNMEASURED.IMPOSSIBLE_ZERO;
    }

    if (reason) out.push({ key: input.key, label: input.label, reason, why: input.why });
  }
  return out;
}

/** True when every material input is present and usable. */
export function isMeasurable(deal = {}, opts) {
  return unmeasuredInputs(deal, opts).length === 0;
}

/** One line a person can read, for a UI or a memo. */
export function describeUnmeasured(unmeasured = []) {
  if (!unmeasured.length) return null;
  const phrase = {
    [UNMEASURED.BLANK]: 'never entered',
    [UNMEASURED.IMPOSSIBLE_ZERO]: 'entered as zero, which cannot be real',
    [UNMEASURED.NOT_A_NUMBER]: 'not a number',
  };
  return unmeasured
    .map((u) => `${u.label} ${phrase[u.reason] ?? u.reason}`)
    .join('; ');
}
