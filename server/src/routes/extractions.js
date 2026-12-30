'use strict';

/**
 * Extraction runs over one uploaded document, and their review.
 *
 *   POST /api/deals/:dealId/documents/:docId/extractions          run one (analyst+)
 *   GET  /api/deals/:dealId/documents/:docId/extractions/latest   newest run, with predictions and review
 *   PUT  /api/deals/:dealId/documents/:docId/extractions/:id/review  save the review (analyst+)
 *
 * Predictions are never stored: they are parsed from the stored model response
 * against the document's own text on every read, so citations always index
 * into the text they are shown against.
 *
 * The server, not the client, is where review rules are enforced. A review
 * may only say a field was CONFIRMED with the value the model extracted for it,
 * as parsed here; a manual value may only be entered where the model
 * abstained, and must be a valid value for its field. Otherwise a client could
 * save any number labelled "confirmed from the document".
 */

const express = require('express');
const { withTenant } = require('../db/pool');
const { requireRole } = require('../middleware/requireSession');
const { tenantDataKey } = require('../crypto/keyring');
const envelope = require('../crypto/envelope');
const {
  runExtraction, predictionsFor, productFields, validValue, isConfigured, ExtractionError,
} = require('../extraction/service');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STATUSES = new Set(['pending', 'confirmed', 'rejected', 'edited']);
const ENTRY_KEYS = new Set(['status', 'value', 'original', 'origin', 'note']);
const MAX_NOTE = 1000;
const EXTRACTOR = 'productExtractor';

const sealJson = (key, tenantId, value) =>
  envelope.seal(key, tenantId, Buffer.from(JSON.stringify(value), 'utf8'));
const openJson = (key, tenantId, blob) =>
  JSON.parse(envelope.open(key, tenantId, Buffer.from(blob)).toString('utf8'));

const audit = (db, req, action, subjectId, detail) => db.query(
  `INSERT INTO audit_log (tenant_id, actor_user_id, action, subject_type, subject_id, detail, ip)
   VALUES ($1,$2,$3,'extraction',$4,$5,$6)`,
  [req.session.tenantId, req.session.userId, action, subjectId,
    detail ? JSON.stringify(detail) : null, req.ip || null],
);

async function tenantKey(db, tenantId) {
  try {
    return { key: await tenantDataKey(db, tenantId) };
  } catch (err) {
    return { keyError: err.code === 'key_destroyed' ? 'key_destroyed' : 'key_unavailable' };
  }
}

/** The document (C1, pages included) if it is on a live deal this tenant can see. */
async function loadDocument(db, tenantId, dealId, docId) {
  const deal = await db.query('SELECT id FROM deals WHERE id = $1 AND deleted_at IS NULL', [dealId]);
  if (!deal.rows[0]) return null;
  const q = await db.query(
    `SELECT id, deal_id, page_count, text_layer, pages_ct FROM deal_documents
     WHERE id = $1 AND deal_id = $2`,
    [docId, dealId],
  );
  const row = q.rows[0];
  if (!row) return null;
  const { key, keyError } = await tenantKey(db, tenantId);
  if (!key) return { error: keyError };
  let pages;
  try { pages = openJson(key, tenantId, row.pages_ct); } catch { return { error: 'decrypt_failed' }; }
  return {
    key,
    document: { id: row.id, dealId: row.deal_id, pageCount: row.page_count, textLayer: row.text_layer, pages },
  };
}

function sameValue(a, b) {
  return a === b || (typeof a === 'number' && typeof b === 'number' && Object.is(a, b));
}

/**
 * Problems with a submitted review (contract C4), judged against the
 * predictions parsed here. Empty when sound.
 */
async function reviewProblems(review, prediction) {
  if (!review || typeof review !== 'object' || Array.isArray(review)) return ['review must be an object'];
  const fields = await productFields();
  const byName = new Map(fields.map((f) => [f.name, f]));
  const problems = [];
  for (const [name, e] of Object.entries(review)) {
    const field = byName.get(name);
    const bad = (why) => problems.push(`${name}: ${why}`);
    if (!field) { bad('not a field'); continue; }
    if (!e || typeof e !== 'object' || Array.isArray(e)) { bad('entry must be an object'); continue; }
    const extra = Object.keys(e).filter((k) => !ENTRY_KEYS.has(k));
    if (extra.length) { bad(`unexpected keys ${extra.join(', ')}`); continue; }
    if (!STATUSES.has(e.status)) { bad(`unknown status ${JSON.stringify(e.status)}`); continue; }
    if (e.note !== undefined && (typeof e.note !== 'string' || e.note.length > MAX_NOTE)) {
      bad(`note must be a string of at most ${MAX_NOTE} characters`);
      continue;
    }
    const predicted = prediction[name];
    if (e.origin === 'extracted') {
      if (!predicted) { bad('marked extracted, but nothing was extracted for it'); continue; }
      if (!sameValue(e.original, predicted.value)) { bad('original does not match the extracted value'); continue; }
      if (e.status === 'edited') {
        // eslint-disable-next-line no-await-in-loop
        if (!await validValue(field, e.value)) bad('edited value is not valid for this field');
      } else if (!sameValue(e.value, predicted.value)) {
        // Confirmed, rejected or pending all carry the extracted value.
        bad(`${e.status} must carry the extracted value; a different value is an edit`);
      }
    } else if (e.origin === 'manual') {
      if (predicted) { bad('a manual entry is only possible where nothing was extracted'); continue; }
      if (e.status !== 'edited') { bad('a manual entry can only be edited'); continue; }
      if (e.original !== null) { bad('a manual entry has no original'); continue; }
      // eslint-disable-next-line no-await-in-loop
      if (!await validValue(field, e.value)) bad('manual value is not valid for this field');
    } else {
      bad(`unknown origin ${JSON.stringify(e.origin)}`);
    }
  }
  return problems;
}

async function present(row, key, document, tenantId) {
  let record;
  try { record = openJson(key, tenantId, row.record_ct); } catch { return { error: 'decrypt_failed' }; }
  let review = null;
  if (row.review_ct) {
    try { review = openJson(key, tenantId, row.review_ct); } catch { return { error: 'decrypt_failed' }; }
  }
  const parsed = await predictionsFor(record, document);
  return {
    extraction: {
      id: row.id,
      documentId: row.document_id,
      extractor: row.extractor,
      model: row.model,
      promptSha: row.prompt_sha,
      servedModel: record.servedModel ?? null,
      // null when the run produced usable answers; otherwise why it abstained
      // (refusal, truncation, unparseable output). Never hidden as "no fields".
      error: parsed.error,
      predictions: parsed.prediction,
      unlocatedQuotes: parsed.unlocatedQuotes || [],
      invalidValues: parsed.invalidValues || [],
      usage: row.usage,
      review,
      reviewVersion: row.review_version,
      reviewedAt: row.reviewed_at ? new Date(row.reviewed_at).toISOString() : null,
      createdAt: new Date(row.created_at).toISOString(),
    },
  };
}

const ROW = `id, document_id, extractor, model, prompt_sha, record_ct, usage, review_ct,
  review_version, reviewed_at, created_at`;

function answer(res, out) {
  if (!out) { res.status(404).json({ error: 'not_found' }); return true; }
  if (out.error) {
    res.status(out.error === 'key_destroyed' ? 410 : 500).json({ error: out.error });
    return true;
  }
  return false;
}

function extractionRoutes({ limiter } = {}) {
  const r = express.Router({ mergeParams: true });

  r.use((req, res, next) => {
    // Malformed ids cannot name anything: 404 here, not a cast error as a 500.
    if (!UUID.test(req.params.dealId || '') || !UUID.test(req.params.docId || '')) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    next();
  });

  // Documents in flight, so a double click is one paid call, not two.
  const inFlight = new Set();

  const gates = [requireRole('analyst', 'vp', 'admin')];
  if (limiter) gates.push(limiter);

  r.post('/', ...gates, async (req, res, next) => {
    const { tenantId, userId } = req.session;
    const { dealId, docId } = req.params;
    try {
      // Existence before configuration: an unconfigured server must not tell a
      // caller whether another firm's document exists.
      const loaded = await withTenant(tenantId, userId, (db) => loadDocument(db, tenantId, dealId, docId));
      if (answer(res, loaded)) return;
      const { document } = loaded;
      if (document.textLayer === 'absent') {
        res.status(422).json({ error: 'no_text_layer', detail: 'scanned PDF: there is no text to extract, and OCR is not supported' });
        return;
      }
      if (!isConfigured()) { res.status(503).json({ error: 'extraction_not_configured' }); return; }
      if (inFlight.has(docId)) { res.status(409).json({ error: 'extraction_in_progress' }); return; }

      inFlight.add(docId);
      let run;
      try {
        run = await runExtraction(document);
      } finally {
        inFlight.delete(docId);
      }

      const out = await withTenant(tenantId, userId, async (db) => {
        const again = await loadDocument(db, tenantId, dealId, docId);
        if (!again || again.error) return again;
        const ins = await db.query(
          `INSERT INTO document_extractions
             (tenant_id, document_id, extractor, model, prompt_sha, record_ct, usage, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
           RETURNING ${ROW}`,
          [tenantId, docId, EXTRACTOR, run.model, run.promptSha,
            sealJson(again.key, tenantId, run.record), run.usage ? JSON.stringify(run.usage) : null, userId],
        );
        const shown = await present(ins.rows[0], again.key, again.document, tenantId);
        // Counts only: the audit log is not encrypted and outlives offboarding.
        await audit(db, req, 'extraction.created', ins.rows[0].id, {
          documentId: docId,
          answered: shown.extraction ? Object.keys(shown.extraction.predictions).length : null,
          error: shown.extraction ? shown.extraction.error : shown.error,
        });
        return shown;
      });
      if (answer(res, out)) return;
      res.status(201).json(out.extraction);
    } catch (err) {
      if (err instanceof ExtractionError) { res.status(err.status).json({ error: err.code }); return; }
      next(err);
    }
  });

  r.get('/latest', async (req, res, next) => {
    const { tenantId, userId } = req.session;
    const { dealId, docId } = req.params;
    try {
      const out = await withTenant(tenantId, userId, async (db) => {
        const loaded = await loadDocument(db, tenantId, dealId, docId);
        if (!loaded || loaded.error) return loaded;
        const q = await db.query(
          `SELECT ${ROW} FROM document_extractions WHERE document_id = $1
           ORDER BY created_at DESC, id DESC LIMIT 1`,
          [docId],
        );
        // No run yet is its own answer, distinct from "run, found nothing".
        if (!q.rows[0]) return { none: true };
        return present(q.rows[0], loaded.key, loaded.document, tenantId);
      });
      if (out && out.none) { res.status(404).json({ error: 'no_extraction' }); return; }
      if (answer(res, out)) return;
      res.json(out.extraction);
    } catch (err) { next(err); }
  });

  r.put('/:extractionId/review', requireRole('analyst', 'vp', 'admin'), async (req, res, next) => {
    const { tenantId, userId } = req.session;
    const { dealId, docId, extractionId } = req.params;
    if (!UUID.test(extractionId || '')) { res.status(404).json({ error: 'not_found' }); return; }
    const { review, version } = req.body || {};
    if (!Number.isInteger(version) || version < 0) {
      res.status(400).json({ error: 'version_required' });
      return;
    }
    try {
      const out = await withTenant(tenantId, userId, async (db) => {
        const loaded = await loadDocument(db, tenantId, dealId, docId);
        if (!loaded || loaded.error) return loaded;
        const q = await db.query(
          `SELECT ${ROW} FROM document_extractions WHERE id = $1 AND document_id = $2 FOR UPDATE`,
          [extractionId, docId],
        );
        const row = q.rows[0];
        if (!row) return null;
        if (row.review_version !== version) return { conflict: row.review_version };

        let record;
        try { record = openJson(loaded.key, tenantId, row.record_ct); } catch { return { error: 'decrypt_failed' }; }
        const parsed = await predictionsFor(record, loaded.document);
        const problems = await reviewProblems(review, parsed.prediction);
        if (problems.length) return { invalid: problems };

        const upd = await db.query(
          `UPDATE document_extractions
             SET review_ct = $1, review_version = review_version + 1, reviewed_by = $2, reviewed_at = now()
           WHERE id = $3
           RETURNING ${ROW}`,
          [sealJson(loaded.key, tenantId, review), userId, extractionId],
        );
        const counts = {};
        for (const e of Object.values(review)) counts[e.status] = (counts[e.status] || 0) + 1;
        await audit(db, req, 'extraction.reviewed', extractionId, { documentId: docId, counts });
        return present(upd.rows[0], loaded.key, loaded.document, tenantId);
      });
      if (out && out.conflict !== undefined) {
        res.status(409).json({ error: 'review_version_conflict', currentVersion: out.conflict });
        return;
      }
      if (out && out.invalid) { res.status(422).json({ error: 'invalid_review', problems: out.invalid }); return; }
      if (answer(res, out)) return;
      res.json(out.extraction);
    } catch (err) { next(err); }
  });

  return r;
}

module.exports = { extractionRoutes, reviewProblems };
