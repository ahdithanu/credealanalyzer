import React, { useMemo } from 'react';
import { Panel } from '../ui/components';
import { money0, pct, mult, num, NA } from '../lib/format';
import {
  compareDebtOptions, describeOption, CONSTRAINT_LABEL, RATE_TYPE, NOT_MODELLED, AXES,
} from '../lib/debtOptions';

/**
 * Several term sheets against one deal.
 *
 * The engine sizes A loan well — three lender tests, the binding one named, a
 * fixed point between the loan, the interest reserve and the basis. What it
 * could not do is help anyone choose WHICH debt, and "what is the appropriate
 * and correct debt" is a selection among quotes, not a calculation on one.
 *
 * THERE IS NO WINNER COLUMN, AND THAT IS THE POINT. The obvious ranking is by
 * proceeds, because proceeds is what a borrower asks for first, and it is the
 * worst available answer: the loan that lends most has the thinnest coverage
 * and usually the highest rate. Four axes each get a leader, and when they
 * disagree the disagreement is the finding.
 *
 * Nothing here is seeded. An invented quote would sit in the comparison under a
 * lender's name looking like an offer somebody made, which is the same failure
 * the unpriceable guard exists to prevent.
 */

const BLANK_SHEET = () => ({
  key: `sheet-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
  lender: '',
  product: '',
  rateType: RATE_TYPE.FIXED,
  interestRate: undefined,
  loanTerm: undefined,
  interestOnlyMonths: undefined,
  maxLTC: undefined,
  minDSCR: undefined,
  minDebtYield: undefined,
  originationFeePct: 0,
});

const CAVEAT = {
  [NOT_MODELLED.FLOATING_RATE]: 'priced at today\u2019s index, not modelled over the hold',
  [NOT_MODELLED.FEE_UNSETTLED]: 'the fee did not settle',
  [NOT_MODELLED.SIZING_UNCONVERGED]: 'the sizing solve did not converge',
};

const AXIS_LABEL = {
  proceeds: 'Most proceeds',
  equity: 'Least equity',
  leveredIRR: 'Best levered IRR',
  dscr: 'Most coverage',
};

/** A rate stored as a percent, edited as a percent. */
const numberOrUndefined = (v) => (v === '' ? undefined : Number(v));

export default function DebtOptions({ deal, onChange }) {
  const sheets = deal.termSheets ?? [];

  const comparison = useMemo(
    () => compareDebtOptions(deal, sheets),
    [deal, sheets],
  );

  const setSheets = (next) => onChange({ ...deal, termSheets: next.length ? next : undefined });
  const patch = (i, field, value) => setSheets(sheets.map((s, n) => (n === i ? { ...s, [field]: value } : s)));

  const byKey = new Map(comparison.options.map((o) => [o.key, o]));

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '12px', height: '100%' }}>
      <Panel
        title="Term sheets"
        right={(
          <button className="btn" type="button" onClick={() => setSheets([...sheets, BLANK_SHEET()])}>
            Add term sheet
          </button>
        )}
      >
        {!sheets.length ? (
          <p className="note">
            No quotes yet. Add a term sheet for each lender you are talking to — the rate and the
            amortization are what make it a quote; a credit box left blank falls back to the
            firm&apos;s own. Nothing is seeded here: an invented quote would sit in the comparison
            under a lender&apos;s name looking like an offer somebody made.
          </p>
        ) : (
          <table className="grid">
            <thead>
              <tr>
                <th>Lender</th>
                <th>Product</th>
                <th>Type</th>
                <th className="r">Rate %</th>
                <th className="r">Amort yrs</th>
                <th className="r">IO mo</th>
                <th className="r">Max LTC</th>
                <th className="r">Min DSCR</th>
                <th className="r">Min DY</th>
                <th className="r">Points</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {sheets.map((s, i) => (
                <tr key={s.key}>
                  <td>
                    <input
                      className="inp" aria-label={`Lender ${i + 1}`} value={s.lender ?? ''}
                      onChange={(e) => patch(i, 'lender', e.target.value)}
                    />
                  </td>
                  <td>
                    <input
                      className="inp" aria-label={`Product ${i + 1}`} value={s.product ?? ''}
                      onChange={(e) => patch(i, 'product', e.target.value)}
                    />
                  </td>
                  <td>
                    <select
                      className="inp" aria-label={`Rate type ${i + 1}`} value={s.rateType ?? RATE_TYPE.FIXED}
                      onChange={(e) => patch(i, 'rateType', e.target.value)}
                    >
                      <option value={RATE_TYPE.FIXED}>Fixed</option>
                      <option value={RATE_TYPE.FLOATING}>Floating</option>
                    </select>
                  </td>
                  {[
                    ['interestRate', 'Rate'],
                    ['loanTerm', 'Amortization'],
                    ['interestOnlyMonths', 'Interest-only months'],
                  ].map(([field, label]) => (
                    <td key={field} className="r">
                      <input
                        className="inp" type="number" aria-label={`${label} ${i + 1}`}
                        value={s[field] ?? ''}
                        onChange={(e) => patch(i, field, numberOrUndefined(e.target.value))}
                      />
                    </td>
                  ))}
                  {/*
                    The credit box, as RATIOS, because that is what sizeDebt takes
                    and what a term sheet quotes: 0.65, 1.25, 0.08. A percent box
                    here would need a conversion per field and the engine's own
                    DEFAULT_DEBT_SIZING is in the same units.
                  */}
                  {[
                    ['maxLTC', 'Max LTC'],
                    ['minDSCR', 'Min DSCR'],
                    ['minDebtYield', 'Min debt yield'],
                  ].map(([field, label]) => (
                    <td key={field} className="r">
                      <input
                        className="inp" type="number" step="0.01" aria-label={`${label} ${i + 1}`}
                        placeholder="firm"
                        value={s[field] ?? ''}
                        onChange={(e) => patch(i, field, numberOrUndefined(e.target.value))}
                      />
                    </td>
                  ))}
                  <td className="r">
                    <input
                      className="inp" type="number" step="0.25" aria-label={`Points ${i + 1}`}
                      value={s.originationFeePct ?? ''}
                      onChange={(e) => patch(i, 'originationFeePct', numberOrUndefined(e.target.value))}
                    />
                  </td>
                  <td>
                    <button
                      className="btn ghost"
                      type="button"
                      aria-label={`Remove term sheet ${i + 1}`}
                      onClick={() => setSheets(sheets.filter((_, n) => n !== i))}
                    >
                      remove
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Panel>

      {sheets.length > 0 && (
        <Panel title={`${comparison.pricedCount} of ${sheets.length} priced`}>
          <table className="grid">
            <thead>
              <tr>
                <th>Lender</th>
                <th>Binding test</th>
                <th className="r">Loan</th>
                <th className="r">Equity</th>
                <th className="r">Levered IRR</th>
                <th className="r">Min DSCR</th>
                <th className="r">Fee</th>
                <th>Reads</th>
              </tr>
            </thead>
            <tbody>
              {comparison.options.map((o) => (
                <tr key={o.key}>
                  <td>
                    {o.lender || <span className="dim2">unnamed</span>}
                    {o.product ? <span className="dim2"> · {o.product}</span> : null}
                  </td>
                  {/*
                    THE BINDING TEST FIRST, not the loan amount. It is the
                    actionable half: an LTC-bound deal is solved with more
                    equity and a coverage-bound deal is not solved with equity
                    at all, and the two call for different phone calls.
                  */}
                  <td>
                    {o.priced
                      ? (o.bindingConstraint
                        ? CONSTRAINT_LABEL[o.bindingConstraint]
                        : <span className="dim2">no test binds</span>)
                      : <span className="dim2">—</span>}
                  </td>
                  <td className="r num">{o.priced ? money0(o.loanAmount) : NA}</td>
                  <td className="r num">{o.priced ? money0(o.equityRequired) : NA}</td>
                  <td className="r num">{o.priced ? pct(o.leveredIRR, 1) : NA}</td>
                  <td className="r num">{o.priced ? mult(o.minDSCR) : NA}</td>
                  <td className="r num">{o.priced ? money0(o.originationFee) : NA}</td>
                  <td className="dim2">{describeOption(o)}</td>
                </tr>
              ))}
            </tbody>
          </table>

          {comparison.pricedCount > 0 && (
            <div style={{ marginTop: '10px', fontSize: '11px' }}>
              <span className="lbl">Leads on</span>{' '}
              {AXES.map((axis) => {
                const leader = comparison.leaders[axis];
                if (!leader) return null;
                const o = byKey.get(leader.key);
                return (
                  <span key={axis} style={{ marginRight: '14px' }}>
                    {AXIS_LABEL[axis]}:{' '}
                    <strong>{o?.lender || leader.key}</strong>
                    {leader.tied.length > 1 && (
                      <span className="dim2"> (tied with {leader.tied.length - 1} other)</span>
                    )}
                  </span>
                );
              })}
            </div>
          )}

          {/*
            Agreement is worth saying when it happens. The cheapest fixed money
            CAN dominate outright, and reporting a disagreement that does not
            exist would be its own distortion.
          */}
          {comparison.pricedCount > 1 && (
            <p className="note">
              {comparison.agreement
                ? 'One option leads on every axis, so there is no tradeoff to resolve here.'
                : 'The axes disagree. There is no best quote on this deal — proceeds and coverage '
                  + 'pull against each other by construction, and which matters is a judgement about '
                  + 'this deal rather than an arithmetic one.'}
            </p>
          )}

          {comparison.sharedBindingConstraint && (
            <p className="warn">
              Every lender is stopped by the same test — {CONSTRAINT_LABEL[comparison.sharedBindingConstraint]}.
              {comparison.sharedBindingConstraint === 'dscr'
                ? ' That is the asset telling you it does not throw off enough NOI to carry more debt '
                  + 'at any of these rates. More equity does not fix a coverage-bound deal, so a '
                  + 'fourth lender is the wrong phone call.'
                : ' The limit is the deal rather than the lender, so shopping further is unlikely to '
                  + 'move the loan.'}
            </p>
          )}

          {comparison.incomparable.length > 0 && (
            <p className="note">
              Not apples to apples: {comparison.incomparable.map((r) => CAVEAT[r] ?? r).join('; ')}. The
              figures above stand, but the comparison between them does not.
            </p>
          )}

          {comparison.incompleteCount > 0 && (
            <p className="note">
              {comparison.incompleteCount} quote{comparison.incompleteCount === 1 ? '' : 's'} could not
              be priced because the deal itself is incomplete. That is not a term sheet problem.
            </p>
          )}

          {comparison.trivial && comparison.pricedCount === 1 && (
            <p className="note">One quote is not a comparison. Add another to see the tradeoff.</p>
          )}
        </Panel>
      )}
    </div>
  );
}
