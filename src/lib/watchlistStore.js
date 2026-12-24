/**
 * Local persistence for the loan maturity watchlist.
 *
 * Its OWN storage key and its OWN schema version, deliberately. The watchlist
 * is research, not underwriting: it must be possible to clear, corrupt, migrate
 * or fill the watchlist without a saved deal or a computed return changing, and
 * the cheapest guarantee of that is that the two never share a key. A test
 * asserts the keys differ and that writing one leaves the other's bytes alone.
 *
 * The quota handling here is thinner than storage.js's three-state probe. That
 * is a conscious duplication rather than an oversight: extracting the probe
 * would mean editing the deals path, and the one thing this feature must not do
 * is disturb it. When a third consumer appears, extract it then.
 */

const STORAGE_KEY = 'cre-deal-analyzer:watchlist';
const SCHEMA_VERSION = 1;
const PROBE_KEY = '__cre_watchlist_probe__';

const UNAVAILABLE = 'unavailable';
const QUOTA = 'quota';

function storage() {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

function isQuotaError(e) {
  if (!e) return false;
  return e.name === 'QuotaExceededError'
    || e.name === 'NS_ERROR_DOM_QUOTA_REACHED'
    || e.name === 'QUOTA_EXCEEDED_ERR'
    || e.code === 22
    || e.code === 1014;
}

/** @returns {'available'|'quota'|'unavailable'} */
export function watchlistStorageStatus() {
  const store = storage();
  if (!store) return UNAVAILABLE;
  try {
    store.setItem(PROBE_KEY, '1');
    store.removeItem(PROBE_KEY);
    return 'available';
  } catch (e) {
    if (!isQuotaError(e)) return UNAVAILABLE;
    // A store that already holds keys and refuses one more is full; one that is
    // empty and refuses the first byte was never given quota at all.
    try { return store.length > 0 ? QUOTA : UNAVAILABLE; } catch { return UNAVAILABLE; }
  }
}

/**
 * Load the saved watchlist.
 *
 * @returns {{properties:Array, error:string|null, migrated:boolean}}
 *   `properties` is ALWAYS an array. Unlike the deals store there is no
 *   "nothing has ever been saved, go and seed samples" state to express: an
 *   empty watchlist is an empty watchlist, and a watchlist is never seeded with
 *   examples, because a sample lead is indistinguishable from a real one once
 *   it is in the list.
 */
export function loadWatchlist() {
  const store = storage();
  if (!store) return { properties: [], error: UNAVAILABLE, migrated: false };

  let raw;
  try {
    raw = store.getItem(STORAGE_KEY);
  } catch {
    return { properties: [], error: UNAVAILABLE, migrated: false };
  }
  if (raw === null) return { properties: [], error: null, migrated: false };

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Keep the corrupt payload for support rather than destroying a
    // researcher's sourcing work.
    try { store.setItem(`${STORAGE_KEY}:corrupt:${Date.now()}`, raw); } catch { /* best effort */ }
    return { properties: [], error: 'corrupt', migrated: false };
  }

  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.properties)) {
    return { properties: [], error: 'corrupt', migrated: false };
  }

  return {
    properties: parsed.properties.filter(isPlausibleProperty).map(normalise),
    error: null,
    migrated: parsed.schemaVersion !== SCHEMA_VERSION,
  };
}

/** @returns {{ok:boolean, error:string|null}} */
export function saveWatchlist(properties) {
  const store = storage();
  if (!store) return { ok: false, error: UNAVAILABLE };
  const payload = {
    schemaVersion: SCHEMA_VERSION,
    savedAt: new Date().toISOString(),
    properties: (properties || []).map(normalise),
  };
  try {
    store.setItem(STORAGE_KEY, JSON.stringify(payload));
    return { ok: true, error: null };
  } catch (e) {
    if (!isQuotaError(e)) return { ok: false, error: 'write-failed' };
    try { return { ok: false, error: store.length > 0 ? QUOTA : UNAVAILABLE }; } catch { return { ok: false, error: UNAVAILABLE }; }
  }
}

export function clearWatchlist() {
  const store = storage();
  if (!store) return false;
  try { store.removeItem(STORAGE_KEY); return true; } catch { return false; }
}

function isPlausibleProperty(p) {
  return Boolean(p) && typeof p === 'object' && Array.isArray(p.loans);
}

/**
 * Put a record in the shape the rest of the module expects, WITHOUT deciding
 * anything about it.
 *
 * No status is computed here and none is stored: `evidenceState`, `loanState`
 * and `maturityBucket` are derived on read from the facts, every time. Storing
 * a derived status is how a record comes back from disk marked documented after
 * the rule for documented has changed.
 */
function normalise(property) {
  return {
    ...property,
    loans: (property.loans || []).filter(Boolean).map((loan) => {
      const { evidenceStatus, bucket, loanState: _ls, active, ...rest } = loan;
      return {
        ...rest,
        evidence: loan.evidence && typeof loan.evidence === 'object' ? loan.evidence : {},
        history: Array.isArray(loan.history) ? loan.history.filter(Boolean) : [],
        conflictingDates: Array.isArray(loan.conflictingDates) ? loan.conflictingDates : [],
      };
    }),
  };
}

export const __internals = { STORAGE_KEY, SCHEMA_VERSION };
