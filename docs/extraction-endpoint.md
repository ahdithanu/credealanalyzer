# Extraction endpoint and live review

How an uploaded document gets extracted, reviewed and applied to a deal.

```
Documents panel ──Review──▶ LiveDocumentReview ──Run extraction──▶ POST …/extractions
                                  │                                    │
                                  │                     model call (product extractor)
                                  │                                    │
                                  ◀──────────── stored run, re-parsed ──┘
                                  │
                       confirm / reject / edit ──▶ PUT …/extractions/:id/review
                                  │                 (validated, versioned, audited)
                       Apply ──▶ save first ──▶ toDealInputs ──▶ the deal's own update path
```

## Routes

All under `/api/deals/:dealId/documents/:docId/extractions`, signed in, tenant-scoped.

| Route | Who | Does |
| --- | --- | --- |
| `POST /` | analyst, vp, admin | Runs the product extractor over the document and stores the run. 201 with the run. |
| `GET /latest` | any role | The newest run, with predictions (contract C2) and the saved review (C4). 404 `no_extraction` when there is none. |
| `PUT /:id/review` | analyst, vp, admin | Saves a review made from `version`. 409 on a stale version, 422 on an invalid review. |

Refusals, each a distinct code:

- **404 `not_found`:** another firm's deal or document, a soft-deleted deal, or a malformed id. This is checked **before** configuration, so an unconfigured server can't confirm whether another firm's document exists.
- **422 `no_text_layer`:** a scanned PDF. No model call is made; there is no OCR.
- **503 `extraction_not_configured`:** the server has no `ANTHROPIC_API_KEY`. Upload, and review of earlier runs, still work.
- **503 `extraction_misconfigured`:** the model API rejected the key.
- **503 `extraction_rate_limited`:** the model API rate-limited the request.
- **502 `extraction_rejected` / `extraction_upstream_failed`:** the model call failed. Nothing is stored, because a stored failure would read as "extracted, found nothing".
- **409 `extraction_in_progress`:** this document is already being extracted. One paid call per click.
- **429:** the firm's hourly extraction allowance is spent (`RATE_LIMIT_EXTRACTION`, default 30). It counts per **tenant**, not per IP, so rotating addresses doesn't reset it.

## What is stored, and what is not

- **The model's response is stored, not predictions.** Predictions are parsed from it on every read, against the document's own page text, so a citation can never index into text other than what it is shown against.
- **Sealed under the tenant data key:** the stored response (it holds verbatim quotes) and the review (it holds values people confirmed or typed), the same way the page text is. Crypto-shredding a tenant shreds both.
- **Kept in the clear:** token counts only, for cost reporting.
- **Database permissions:** the app role can INSERT a run and UPDATE only the review columns. A stored model response can't be edited.
- **Tenant isolation:** extractions reference documents through a composite `(document_id, tenant_id)` key, because foreign-key checks bypass row-level security. Deleting a document cascades to its runs.

## The review rules the server enforces

The client can't be trusted to label a number as "confirmed from the document", so the server checks every saved review against its own parse of the stored response:

- `confirmed`, `rejected` and `pending` must carry exactly the value the model extracted. A different value is an edit.
- `edited` must be a valid value for the field's kind.
- A manual entry is allowed only where the model abstained, and only as an edit.
- Unknown fields, unknown statuses, unexpected keys and notes over 1000 characters are refused.

## Applying to a deal

`Apply` first waits for the review to be saved. If the save fails, or the review lost a version conflict, nothing is applied: a value that moves a financial model must be on record as confirmed.

- **Patch:** `toDealInputs` turns confirmed and edited values only into a patch for the document's own deal, applied through the same update path as any other edit (so it's persisted and audited the same way).
- **What the screen reports:**
  - which inputs changed;
  - which fields have no deal input;
  - which inputs rest on an underwriting assumption rather than a stated figure;
  - what was not applied, and why.

## The server's copy of the extractor

The server image is built from `./server` and can't import the root `src/`. So `npm run vendor-extraction` writes the product extractor into `server/src/extraction/vendor/` as `.mjs`. `server/test/extractionVendor.test.js` fails if the copy differs from what that command would write, or if the server's prompt hash differs from the client's. A changed prompt can't leave the server asking an old question.

## Not done

- **Never run against the model.** Every test uses a fake transport returning hand-written fixture responses. No extraction quality is measured here, and the draft fields have no eval (`docs/product-fields.md`).
- **AWS deployment:** the ECS task definition doesn't receive `ANTHROPIC_API_KEY` yet. The infrastructure code must pass it from Secrets Manager like the SSO broker credentials. Until then, extraction answers 503 on AWS while everything else works.
- **Synchronous:** a large document at effort `high` can take minutes. The request holds the connection for that long. A background job with polling is the fix if load-balancer timeouts bite.
- **OCR:** scans are refused, not read.
