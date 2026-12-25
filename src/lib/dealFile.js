/**
 * One deal, as a file (P6).
 *
 * The app is browser-local and single-user, so a deal lives in one person's
 * localStorage on one machine. Moving it — to a colleague, to a laptop, into a
 * ticket — had no route at all: the portfolio CSV is a report, not a record,
 * and nothing it writes can be read back.
 *
 * This is a record. It round-trips: `parseDealFile(serializeDealFile(d))`
 * returns the deal the engine would run, and a test asserts the two models are
 * identical rather than merely similar.
 *
 * TWO RULES, both learned elsewhere in this codebase:
 *
 * 1. DERIVED VALUES ARE NEVER WRITTEN. `metrics` and `model` are stripped, for
 *    the same reason storage.js strips them: a cached number that survives an
 *    engine correction is worse than no number, and a file is a far longer-lived
 *    carrier of a stale figure than a localStorage key.
 *
 * 2. AN IMPORT NEVER OVERWRITES. A file whose deal id already exists arrives as
 *    a separate, renamed deal and the collision is reported. Silently replacing
 *    somebody's open underwriting with a file they double-clicked is the one
 *    failure here that destroys work.
 *
 * Nothing in this module touches the network or the DOM. It turns a deal into
 * text and text into a deal; `fileIo.js` moves the bytes.
 */

/** Bumped only when the envelope's own shape changes, not when a deal field is added. */
export const DEAL_FILE_VERSION = 1;

/** What this file is, so a JSON file from somewhere else is refused by name. */
export const DEAL_FILE_KIND = 'cre-deal-analyzer/deal';

export const SEVERITY = { ERROR: 'error', WARNING: 'warning' };

/**
 * Keys whose value is text and must never be coerced to a number.
 *
 * `id` is here because storage.js accepts a string OR a numeric id, so a
 * numeric-looking string id is a legitimate identity, not a mistyped figure.
 * Coercing it would silently re-identify the deal.
 */
const TEXT_KEYS = new Set([
  'id', 'name', 'stage', 'owner', 'program', 'propertyType', 'constructionType', 'location',
]);

/** Keys the app stores as booleans. A file may carry "true"/"false" as text. */
const BOOLEAN_KEYS = new Set(['reassessOnSale', 'sizeDebtToConstraints']);

/** Derived, recomputed on load, never written to a file. */
const DERIVED_KEYS = ['metrics', 'model'];

const NUMERIC_TEXT = /^-?\d+(\.\d+)?$/;

/** Strip what must not travel, and state the promote structure explicitly. */
function forFile(deal) {
  const out = { ...deal };
  for (const k of DERIVED_KEYS) delete out[k];
  // A missing key and a null are the same fact — this deal has no promote
  // structure — but only one of them says so, and a file read on another
  // machine cannot tell "no structure" from "field lost in transit".
  out.waterfall = deal.waterfall && typeof deal.waterfall === 'object' && !Array.isArray(deal.waterfall)
    ? deal.waterfall
    : null;
  return out;
}

/** The envelope: what this is, what wrote it, and when. */
export function toDealFile(deal = {}) {
  return {
    kind: DEAL_FILE_KIND,
    fileVersion: DEAL_FILE_VERSION,
    exportedAt: new Date().toISOString(),
    deal: forFile(deal),
  };
}

/** Pretty-printed, because a person reads and sometimes edits these by hand. */
export function serializeDealFile(deal = {}) {
  return `${JSON.stringify(toDealFile(deal), null, 2)}\n`;
}

/** A filename that says which deal it is, safe on every filesystem. */
export function dealFileName(deal = {}) {
  const base = String(deal.name ?? 'deal')
    .trim()
    .replace(/[^\w\s-]/g, '')
    .replace(/\s+/g, '-')
    .toLowerCase() || 'deal';
  return `${base}.deal.json`;
}

/**
 * Read a deal file.
 *
 * Coercions are APPLIED AND REPORTED, never applied silently. A hand-edited
 * file with `"purchasePrice": "12000000"` would otherwise reach the engine as a
 * string, where `+` concatenates and the arithmetic goes wrong somewhere far
 * away from the cause. Refusing the whole deal for one quoted number would be
 * useless to the person holding the file, so each one is fixed and named.
 *
 * @returns {{deal:Object|null, issues:Array<{severity:string, field?:string, reason:string}>,
 *            meta:{fileVersion:number|null, exportedAt:string|null}}}
 */
export function parseDealFile(text) {
  const issues = [];
  const fail = (reason) => ({ deal: null, issues: [{ severity: SEVERITY.ERROR, reason }], meta: emptyMeta() });

  let parsed;
  try {
    parsed = JSON.parse(String(text ?? ''));
  } catch {
    return fail('This is not a JSON file.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return fail('This file does not contain a deal.');
  }
  if (parsed.kind !== DEAL_FILE_KIND) {
    return fail(`This is not a deal file (its kind is ${JSON.stringify(parsed.kind ?? null)}).`);
  }
  if (Number(parsed.fileVersion) > DEAL_FILE_VERSION) {
    return fail(
      `This file was written by a newer version of the app (file version ${parsed.fileVersion}, `
      + `this build reads ${DEAL_FILE_VERSION}). Update before importing it.`,
    );
  }
  if (!parsed.deal || typeof parsed.deal !== 'object' || Array.isArray(parsed.deal)) {
    return fail('This file has no deal in it.');
  }

  const meta = {
    fileVersion: Number.isFinite(Number(parsed.fileVersion)) ? Number(parsed.fileVersion) : null,
    exportedAt: typeof parsed.exportedAt === 'string' ? parsed.exportedAt : null,
  };

  const deal = coerce(parsed.deal, issues, '');
  for (const k of DERIVED_KEYS) {
    if (k in deal) {
      delete deal[k];
      issues.push({
        severity: SEVERITY.WARNING,
        field: k,
        reason: `${k} was in the file and has been dropped; it is recomputed from the inputs.`,
      });
    }
  }
  if (deal.id === undefined || deal.id === null || deal.id === '') {
    issues.push({ severity: SEVERITY.WARNING, field: 'id', reason: 'No id in the file; one will be assigned.' });
  }
  if (!deal.name) {
    issues.push({ severity: SEVERITY.WARNING, field: 'name', reason: 'No name in the file.' });
  }

  return { deal, issues, meta };
}

const emptyMeta = () => ({ fileVersion: null, exportedAt: null });

/**
 * Fix the types a hand-edited or hand-written file gets wrong, and say so.
 *
 * Recurses into `assumptions` only. `rentRoll` is an array of records with its
 * own reader and is passed through untouched — guessing at the types inside
 * somebody's rent roll is how a tenant name becomes a number.
 */
function coerce(source, issues, path) {
  const out = {};
  for (const [key, value] of Object.entries(source)) {
    const where = path ? `${path}.${key}` : key;

    if (key === 'assumptions' && value && typeof value === 'object' && !Array.isArray(value)) {
      out[key] = coerce(value, issues, where);
      continue;
    }
    if (typeof value !== 'string') {
      out[key] = value;
      continue;
    }

    if (BOOLEAN_KEYS.has(key) && (value === 'true' || value === 'false')) {
      out[key] = value === 'true';
      issues.push({
        severity: SEVERITY.WARNING, field: where,
        reason: `${where} was the text ${JSON.stringify(value)} and has been read as a boolean.`,
      });
      continue;
    }
    if (!TEXT_KEYS.has(key) && NUMERIC_TEXT.test(value.trim())) {
      out[key] = Number(value.trim());
      issues.push({
        severity: SEVERITY.WARNING, field: where,
        reason: `${where} was the text ${JSON.stringify(value)} and has been read as the number ${Number(value.trim())}.`,
      });
      continue;
    }
    out[key] = value;
  }
  return out;
}

/**
 * Add an imported deal to a portfolio WITHOUT replacing anything.
 *
 * An id already in use does not mean "the same deal". Two people working from
 * the same seeded sample portfolio have the same ids for different work, and a
 * file double-clicked in that state would otherwise overwrite whichever deal
 * happened to collide. The import lands as a separate deal, renamed so it can
 * be told apart on the pipeline, and the collision is reported.
 *
 * @returns {{deals:Array, imported:Object, renamed:boolean, replacedNothing:true}}
 */
export function importDeal(existing = [], incoming = {}, { now = Date.now } = {}) {
  const taken = new Set(existing.map((d) => String(d.id)));
  const wanted = incoming.id === undefined || incoming.id === null || incoming.id === ''
    ? null
    : String(incoming.id);

  const collides = wanted !== null && taken.has(wanted);
  const needsId = wanted === null || collides;

  let id = incoming.id;
  if (needsId) {
    id = now();
    while (taken.has(String(id))) id += 1;
  }

  const imported = {
    ...incoming,
    id,
    // Renamed ONLY on a collision. An import into a portfolio that has never
    // seen this deal keeps its name exactly, because a file moved between two
    // of your own machines should not acquire a suffix.
    name: collides ? `${incoming.name ?? 'Untitled deal'} (imported)` : incoming.name,
  };

  return {
    deals: [...existing, imported],
    imported,
    renamed: collides,
    collidedWith: collides ? existing.find((d) => String(d.id) === wanted) ?? null : null,
    replacedNothing: true,
  };
}
