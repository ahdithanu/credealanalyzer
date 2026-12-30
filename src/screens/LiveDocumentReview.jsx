import React, { useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../lib/api';
import { toDealInputs } from '../lib/ingest/toDealInputs';
import { initialReview } from '../lib/ingest/review';
import DocumentReview from './DocumentReview';

/**
 * The Document review screen, against the server: load a document and its
 * latest extraction run, run one, save every review decision, and apply
 * confirmed values to the deal.
 *
 * Three rules shape it:
 *
 *   - "Never extracted", "extraction refused", and "extracted, found nothing"
 *     are different facts and are shown differently. None reads as another.
 *   - Every review decision is saved, with the version it was made from. A
 *     save that loses to someone else's (409) stops further saves and says so,
 *     rather than overwriting their decisions or silently dropping these.
 *   - Nothing is applied to the deal unless the review it comes from is saved.
 *     The values that move a financial model must be on record as confirmed.
 */

const NOT_CONFIGURED = 'Extraction is not configured on this server (no model API key). Upload and review of earlier runs still work.';

export function runErrorText(err) {
  const code = err instanceof ApiError ? err.code : null;
  switch (code) {
    case 'extraction_not_configured': return NOT_CONFIGURED;
    case 'extraction_misconfigured': return 'The server\'s model API key was rejected. Nothing was extracted.';
    case 'no_text_layer': return 'This PDF has no text layer (a scan). There is no text to extract, and OCR is not supported.';
    case 'extraction_in_progress': return 'An extraction of this document is already running.';
    case 'extraction_rate_limited': return 'Your firm has reached its extraction limit for now. Try again later.';
    case 'extraction_rejected':
    case 'extraction_upstream_failed': return 'The model service failed. Nothing was extracted or stored.';
    case 'forbidden': return 'Your role cannot run extractions.';
    default: return `Extraction failed${code ? ` (${code})` : ''}.`;
  }
}

/** Why a stored run has no answers, in words. null when it has answers. */
export function runAbstainedText(error) {
  if (!error) return null;
  if (error.startsWith('refusal')) return `The model declined to answer (${error}). No field was extracted.`;
  if (error.startsWith('stop:')) return `The model's answer was cut off (${error}). No field was extracted.`;
  if (error.startsWith('served-by:')) return `The answer came from a different model (${error}), so it is not used.`;
  if (error === 'unparseable') return 'The model\'s answer could not be read. No field was extracted.';
  return `No field was extracted (${error}).`;
}

/**
 * The review to resume from: every prediction pending, with the saved
 * decisions laid over it. A saved review need not name every predicted field
 * (the server accepts a partial one), and a field missing from it must come
 * back as pending, not vanish from review where nobody can confirm or reject it.
 */
export function resumeReview(predictions, saved) {
  if (!saved) return undefined;
  let base = {};
  try { base = initialReview(predictions || {}); } catch { base = {}; }
  return { ...base, ...saved };
}

export default function LiveDocumentReview({ dealId, docId, deal, onApplyDeal }) {
  const [document, setDocument] = useState(null);
  const [extraction, setExtraction] = useState(undefined); // undefined: loading; null: never run
  const [loadError, setLoadError] = useState(null);
  const [running, setRunning] = useState(false);
  const [runError, setRunError] = useState(null);
  const [saveState, setSaveState] = useState({ status: 'idle', error: null });
  const [applied, setApplied] = useState(null);

  // The version the next save is made from, and the save chain, kept in refs
  // so rapid decisions are saved in order, each from the version before it.
  const version = useRef(0);
  const chain = useRef(Promise.resolve(true));
  const conflicted = useRef(false);

  const adopt = (run) => {
    setExtraction(run);
    version.current = run ? run.reviewVersion : 0;
    conflicted.current = false;
    setSaveState({ status: 'idle', error: null });
    setApplied(null);
  };

  useEffect(() => {
    let live = true;
    setDocument(null);
    setExtraction(undefined);
    setLoadError(null);
    Promise.all([api.getDocument(dealId, docId), api.getLatestExtraction(dealId, docId)])
      .then(([doc, run]) => { if (live) { setDocument(doc); adopt(run); } })
      .catch((err) => { if (live) setLoadError(err instanceof ApiError ? err.code || `HTTP ${err.status}` : 'unreachable'); });
    return () => { live = false; };
  }, [dealId, docId]);

  const run = async () => {
    setRunning(true);
    setRunError(null);
    try {
      adopt(await api.extractDocument(dealId, docId));
    } catch (err) {
      setRunError(runErrorText(err));
    } finally {
      setRunning(false);
    }
  };

  const save = (review) => {
    if (!extraction) return chain.current;
    const id = extraction.id;
    chain.current = chain.current.then(async () => {
      if (conflicted.current) return false;
      setSaveState({ status: 'saving', error: null });
      try {
        const saved = await api.saveExtractionReview(dealId, docId, id, review, version.current);
        version.current = saved.reviewVersion;
        setSaveState({ status: 'saved', error: null });
        return true;
      } catch (err) {
        if (err instanceof ApiError && err.code === 'review_version_conflict') {
          conflicted.current = true;
          setSaveState({ status: 'conflict', error: 'Someone else saved a review of this run. Reload to see it; your later decisions are not saved.' });
        } else {
          setSaveState({ status: 'failed', error: `Your last decision was not saved (${err instanceof ApiError ? err.code || err.status : 'unreachable'}).` });
        }
        return false;
      }
    });
    return chain.current;
  };

  const apply = async (_values, review) => {
    setApplied(null);
    // Save first and wait: nothing reaches the deal off the record.
    const ok = await save(review);
    if (!ok) {
      setApplied({ refused: 'The review could not be saved, so nothing was applied to the deal.' });
      return;
    }
    if (!deal || deal.id !== dealId) {
      setApplied({ refused: 'This document belongs to a deal that is not open. Nothing was applied.' });
      return;
    }
    const result = toDealInputs(review, deal);
    const inputs = Object.keys(result.patch);
    if (inputs.length) onApplyDeal({ ...deal, ...result.patch });
    setApplied({ result, inputs });
  };

  if (loadError) return <div className="notice" role="alert">This document could not be loaded ({loadError}).</div>;
  if (!document || extraction === undefined) return <div className="empty">Loading document</div>;

  const noText = document.textLayer === 'absent';
  const abstained = extraction ? runAbstainedText(extraction.error) : null;

  return (
    <div className="live-review">
      <div className="live-review-bar" style={{ display: 'flex', gap: '10px', alignItems: 'center', marginBottom: '12px' }}>
        <strong>{document.filename ?? 'Document'}</strong>
        <span className="dim">{document.pageCount} page{document.pageCount === 1 ? '' : 's'}</span>
        <span className="spacer" style={{ flex: 1 }} />
        {extraction && <span className="dim" data-testid="run-meta">Run {new Date(extraction.createdAt).toLocaleString()} · {extraction.model}</span>}
        {!noText && (
          <button className="btn" onClick={run} disabled={running}>
            {running ? 'Extracting' : extraction ? 'Run again' : 'Run extraction'}
          </button>
        )}
      </div>

      {runError && <div className="notice" role="alert" data-testid="run-error">{runError}</div>}
      {extraction === null && !noText && (
        <div className="empty" data-testid="never-extracted">
          This document has not been extracted yet. Running extraction sends its text to the model and stores the answers for review.
        </div>
      )}
      {extraction && extraction.review === null && extraction.reviewVersion === 0 && extraction.predictions && Object.keys(extraction.predictions).length > 0 && (
        <div className="dim" style={{ marginBottom: '8px' }}>Nothing from this run is applied until you confirm it.</div>
      )}
      {abstained && <div className="notice" role="status" data-testid="run-abstained">{abstained}</div>}
      {extraction && running === false && extraction.unlocatedQuotes?.length > 0 && (
        <div className="notice" data-testid="unlocated">
          {extraction.unlocatedQuotes.length} answer{extraction.unlocatedQuotes.length === 1 ? '' : 's'} quoted text that is not in the document. They are marked below; check each against the document before confirming.
        </div>
      )}
      {saveState.error && <div className="notice neg" role="alert" data-testid="save-error">{saveState.error}</div>}
      {saveState.status === 'saving' && <div className="dim" data-testid="saving">Saving</div>}

      {(extraction || noText) && (
        <DocumentReview
          document={document}
          predictions={extraction ? extraction.predictions : {}}
          initial={extraction ? resumeReview(extraction.predictions, extraction.review) : undefined}
          onReviewChange={save}
          onApply={apply}
        />
      )}

      {applied && applied.refused && <div className="notice neg" role="alert" data-testid="apply-refused">{applied.refused}</div>}
      {applied && applied.result && (
        <div className="notice" data-testid="apply-result">
          {applied.inputs.length
            ? <div>Applied to the deal: {applied.inputs.join(', ')}.</div>
            : <div>No confirmed value maps to a deal input, so the deal is unchanged.</div>}
          {applied.result.assumptions.length > 0 && (
            <div>Set by an underwriting assumption, not a stated figure: {applied.result.assumptions.map((a) => `${a.input} (${a.reason})`).join('; ')}.</div>
          )}
          {applied.result.unmapped.length > 0 && (
            <div className="dim">No deal input for: {applied.result.unmapped.map((u) => u.field).join(', ')}.</div>
          )}
          {applied.result.invalid.length + applied.result.incomplete.length > 0 && (
            <div className="neg">Not applied: {[...applied.result.invalid.map((i) => `${i.field} (${i.reason})`), ...applied.result.incomplete.map((i) => `${i.input} (${i.reason})`)].join('; ')}.</div>
          )}
        </div>
      )}
    </div>
  );
}
