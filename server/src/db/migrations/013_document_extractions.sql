-- One model extraction run over one uploaded document, and the human review of
-- it.
--
-- What is stored is the model's RESPONSE (the record productExtractor's
-- recordResponse() keeps), not the parsed predictions. Predictions are derived
-- on read by parseRecord() against the document's own page text, so a parser
-- fix applies to every stored run and the citation offsets can never disagree
-- with the text they point into.
--
-- The record holds verbatim quotes from the document, and the review holds
-- values an analyst confirmed or typed. Both are document content, so both are
-- sealed under the tenant data key exactly as deal_documents.pages_ct is.
-- Crypto-shredding a tenant therefore shreds its extractions too.

-- The composite key below needs (id, tenant_id) to be unique on documents.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'deal_documents_id_tenant_unique') THEN
    ALTER TABLE deal_documents ADD CONSTRAINT deal_documents_id_tenant_unique UNIQUE (id, tenant_id);
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS document_extractions (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  document_id    uuid NOT NULL,
  -- Which extractor, prompt and model produced this. promptSha changes when the
  -- prompt or schema does, so runs from different prompts are never confused.
  extractor      text NOT NULL,
  model          text NOT NULL,
  prompt_sha     text NOT NULL CHECK (prompt_sha ~ '^[0-9a-f]{64}$'),
  -- Sealed JSON: { id, servedModel, stopReason, stopDetails, text, usage }.
  record_ct      bytea NOT NULL,
  -- Token counts only (no content), kept in the clear for cost reporting.
  usage          jsonb,
  -- Sealed JSON, contract C4. NULL until someone saves a review: never an
  -- empty object that would read as "reviewed, nothing confirmed".
  review_ct      bytea,
  -- Optimistic concurrency for the review: a save must name the version it
  -- was made from, so two analysts cannot silently overwrite each other.
  review_version integer NOT NULL DEFAULT 0 CHECK (review_version >= 0),
  reviewed_by    uuid REFERENCES users(id) ON DELETE SET NULL,
  reviewed_at    timestamptz,
  created_by     uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  -- Composite for the same reason as deal_documents_deal_fk: foreign key
  -- checks bypass row level security, so a key on document_id alone would let
  -- a tenant attach an extraction to another firm's document.
  CONSTRAINT document_extractions_document_fk FOREIGN KEY (document_id, tenant_id)
    REFERENCES deal_documents (id, tenant_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS document_extractions_document_idx
  ON document_extractions (document_id, created_at DESC);

SELECT apply_tenant_isolation('document_extractions');

-- Rows are written once; afterwards only the review columns change.
GRANT SELECT, INSERT ON document_extractions TO app_user;
GRANT UPDATE (review_ct, review_version, reviewed_by, reviewed_at) ON document_extractions TO app_user;
