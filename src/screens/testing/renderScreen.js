/**
 * The screen suite's render harness and its one shared assertion.
 *
 * React Testing Library is not a dependency of this project, and adding one is
 * not part of the change these tests belong to, so this is the small piece of it
 * the suite actually needs: mount a component into a detached node inside act(),
 * hand back the container, tear it down.
 *
 * It lives OUTSIDE `__tests__/` and it uses no test-runner globals. Both of
 * those were forced by Create React App — its jest testMatch collected every
 * file under a `__tests__` directory as a suite, so a helper there failed with
 * "must contain at least one test", and eslint-config-react-app only gave the
 * jest env to files inside it, so a bare `expect` was a no-undef build error.
 *
 * Neither constraint survives the move to Vitest: the run is scoped by filename
 * (see `test.include` in vite.config.js), so a helper is collected only if it is
 * named like a test, and `expect` is a global under `globals: true`. The shape
 * is kept anyway, because it is the better one — a helper that throws its own
 * Error carries the message the reader needs and works when called from
 * anything, and the runner reports it as a failure exactly as expect() would.
 * Do not "simplify" this to expect(); the excerpt-building below is the whole
 * value of the assertion.
 */

import React from 'react';
import { createRoot } from 'react-dom/client';
import * as testUtils from 'react-dom/test-utils';

// React 18.3 moved act onto the React package and deprecated the test-utils
// export, which warns on every call. Prefer the new home; fall back so the
// harness does not depend on which of the two the installed React exposes.
const act = typeof React.act === 'function' ? React.act : testUtils.act;

/**
 * The strings that must never reach a user.
 *
 * Every one of them is the visible end of a defect this project has actually
 * shipped: a division by an unknown, a template literal over an absent field, an
 * IRR solver that overflowed, a percentage of nothing. They are checked against
 * innerHTML rather than textContent so that a NaN inside an attribute — an SVG
 * path `d`, a `style="width: NaN%"`, a `title` — is caught too. Those never
 * appear as text and are exactly where the arithmetic bugs hide.
 */
export const IMPOSSIBLE_NUMBERS = ['NaN', 'undefined', 'Infinity', '$NaN', '-$NaN', 'NaN%'];

/** Mount `element`, returning `{ container, unmount }`. */
export function renderScreen(element) {
  // React 18 requires this flag before it will accept act().
  window.IS_REACT_ACT_ENVIRONMENT = true;

  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => { root.render(React.createElement(React.StrictMode, null, element)); });

  return {
    container,
    unmount() {
      act(() => { root.unmount(); });
      container.remove();
    },
  };
}

/** Render, run `body(container)`, and always unmount. */
export function withScreen(element, body) {
  const { container, unmount } = renderScreen(element);
  try {
    return body(container);
  } finally {
    unmount();
  }
}

/**
 * THE assertion. Run on every screen against every case.
 *
 * An underwriting screen that prints NaN, undefined or Infinity has stopped
 * being wrong about a number and started being wrong about arithmetic, and every
 * screen-level defect this project has found was of that shape. A missing figure
 * has exactly one correct rendering here and it is `n/a` (format.js NA) — never
 * a zero, never a blank, and never the JavaScript spelling of the absence.
 *
 * @param {Element} container rendered output
 * @param {string}  label     what was rendered, for the failure message
 */
export function assertNoImpossibleNumbers(container, label) {
  const html = container.innerHTML;
  const hits = IMPOSSIBLE_NUMBERS.filter((token) => html.includes(token));
  if (hits.length === 0) return;

  // Show where, not just that: a bare "contains NaN" on a 200KB table is
  // unactionable. Each hit is reported with the markup either side of it.
  const excerpts = hits.map((token) => {
    const at = html.indexOf(token);
    return `  ${token} at ${at}: …${html.slice(Math.max(0, at - 120), at + 120)}…`;
  });
  throw new Error(
    `${label}: rendered output contains ${hits.join(', ')}. ` +
    'A figure the model could not compute must render as an explicit absence (n/a), ' +
    `never as the JavaScript spelling of one.\n${excerpts.join('\n')}`,
  );
}

/** Click, inside act(), the way a user would. */
export function click(el) {
  if (!el) throw new Error('click: no element');
  act(() => { el.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
}

/**
 * Click, and flush what the handler awaits.
 *
 * click() above wraps a SYNCHRONOUS act(), which is correct for a handler that
 * sets state and returns. An async handler sets its state after its first
 * await — by which time act() has already exited, so the assertion runs
 * against a DOM that has not updated and React warns about a state update
 * outside act(). Awaiting an async act() lets the microtask queue drain
 * inside the batch before it exits.
 *
 * Use this for any control that awaits something (an API call, a dynamic
 * import); use click() for everything else, because an unnecessary async act
 * hides ordering bugs by giving the component extra ticks to settle.
 */
export async function clickAsync(el) {
  if (!el) throw new Error('clickAsync: no element');
  await act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

/**
 * Set a form control's value the way React's synthetic onChange expects.
 *
 * Assigning `el.value` directly does not notify React 18, because it caches the
 * previous value on the node; the native setter has to be called explicitly.
 */
export function setValue(el, value) {
  if (!el) throw new Error('setValue: no element');
  const proto = el instanceof window.HTMLSelectElement
    ? window.HTMLSelectElement.prototype
    : el instanceof window.HTMLTextAreaElement
      ? window.HTMLTextAreaElement.prototype
      : window.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
  act(() => {
    setter.call(el, String(value));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

/** Every button whose visible text matches. */
export function buttonsByText(container, pattern) {
  return [...container.querySelectorAll('button')].filter((b) => pattern.test(b.textContent));
}

/** Visible text only, for assertions about what a reader actually sees. */
export function text(container) {
  return container.textContent || '';
}

/**
 * Pick a file in a file input, the way a user would.
 *
 * `files` is read-only on an HTMLInputElement, so it has to be defined onto the
 * node; and the handler reads the file asynchronously through FileReader, so
 * the change event is dispatched inside an ASYNC act() that lets the reader's
 * callback and the state update it causes settle before the assertion runs.
 *
 * Returns the File, so a test can assert against the name the handler reports.
 */
export async function pickFile(input, body, { name = 'watchlist.csv', type = 'text/csv' } = {}) {
  if (!input) throw new Error('pickFile: no input');
  const file = new File([body], name, { type });
  Object.defineProperty(input, 'files', { value: [file], configurable: true });
  await act(async () => {
    input.dispatchEvent(new Event('change', { bubbles: true }));
    // Several turns of the MACROTASK queue, not one. jsdom's FileReader
    // resolves on a queued task that lands after the first setTimeout(0), so a
    // single flush exits act() with the handler still suspended at its await —
    // the assertion then runs against a DOM that never updated, and the test
    // fails as though the handler had not fired at all.
    for (let i = 0; i < 10; i += 1) {
      await new Promise((r) => setTimeout(r, 0));
    }
  });
  return file;
}
