'use strict';

const config = require('../config');

/**
 * Where a login is allowed to land.
 *
 * Both sign-in paths take a caller-supplied `next`, keep it across the
 * handshake, and redirect to it AFTER the session cookie is set. That makes it
 * the one value in the product that turns our own domain into a bounce for
 * somebody else's: a link reading
 * `https://app.example.com/auth/start?next=...` is ours right up until the
 * last hop, and a user who has just typed their credentials into a page they
 * trusted is exactly the user who will not look at the address bar again.
 *
 * WHY THIS IS NOT A STRING CHECK. It used to be
 * `to.startsWith('/') && !to.startsWith('//')`, written in two places, and it
 * reads as though it admits only relative paths. It does not. The value is
 * later handed to `new URL(stored, appOrigin)`, and the WHATWG URL parser
 * treats a backslash in a special scheme exactly as it treats a slash — so
 * `/\evil.example` begins with one slash, is not two slashes, and resolves to
 * `http://evil.example/`. `/..//evil.example` is worse: it resolves on our
 * origin the first time, which is what a prefix check would see, and its
 * NORMALISED form `//evil.example` resolves off it the second time.
 *
 * So the question asked here is the one that matters — where does the browser
 * actually end up — and it is asked with the same resolver the route uses,
 * twice:
 *
 *   1. Resolve the candidate against our origin. A result anywhere else is
 *      refused, whatever the string looked like.
 *   2. Resolve the NORMALISED result again and require it to be unchanged.
 *      What gets stored is re-resolved later by routes/auth.js, so a value
 *      that is safe once and unsafe the second time must not be stored.
 *
 * The normalised form is what is returned and stored, never the caller's
 * string, so the value that survives is one this function has already seen
 * resolve onto our own origin.
 */
const ORIGIN = new URL(config.appOrigin).origin;

/** The path a candidate resolves to on our origin, or null if it leaves it. */
function resolveOnOrigin(to) {
  // A redirect target is a path. Anything with a scheme, an authority, or a
  // leading space or tab that the parser would strip is not one.
  if (typeof to !== 'string' || !to.startsWith('/')) return null;
  let u;
  try { u = new URL(to, config.appOrigin); } catch { return null; }
  if (u.origin !== ORIGIN) return null;
  return `${u.pathname}${u.search}${u.hash}`;
}

/**
 * @param {unknown} to        the caller's `next`
 * @param {string} fallback   where to go instead; the app's root
 * @returns {string} a path on our own origin, stable under re-resolution
 */
function safeRedirect(to, fallback = '/') {
  const once = resolveOnOrigin(to);
  if (once === null) return fallback;
  if (resolveOnOrigin(once) !== once) return fallback;
  return once;
}

module.exports = { safeRedirect, ORIGIN };
