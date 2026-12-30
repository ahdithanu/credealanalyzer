#!/usr/bin/env python3
"""Break each guarded behaviour of the extraction eval, confirm a test fails.

    python3 -I scripts/mutation-check.py                 # every mutation
    python3 -I scripts/mutation-check.py "debt options"  # only matching ones

An argument filters mutations by a substring of their description or path. Each
mutation still runs the WHOLE suite it belongs to — narrowing that would be a
different and weaker check, since a mutation in one module is often caught by a
test in another. A filtered run says so in its summary and must never be quoted
as a clean harness.

A suite that passes is only evidence if it can fail. Each mutation below is a
plausible regression in one guard: the source is edited, the extraction
tests run, and the mutation counts as CAUGHT only if they fail. The original
file is restored whatever happens. Exit status is non-zero if any mutation
survives or any mutation no longer applies (the code moved; update it here
rather than letting a check silently stop checking).
"""

import os
import pathlib
import subprocess
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
X = "src/extraction/"

# (file, old, new, what the mutation breaks)
MUTATIONS = [
    ("src/lib/materialInputs.js", "    if (raw === undefined || raw === null || raw === '') {",
     "    if (false) {", "a blank revenue reads as measured"),
    ("src/lib/materialInputs.js", "      else if (n === 0 && input.zeroIsImpossible && countImpossibleZero) reason = UNMEASURED.IMPOSSIBLE_ZERO;",
     "      else if (false) reason = UNMEASURED.IMPOSSIBLE_ZERO;",
     "a typed zero reads as measured at the screening layer"),
    ("src/lib/finance.js", "  if (!modellable || N === 0 || baseProjectCost <= 0 || unmeasured.length) {",
     "  if (!modellable || N === 0 || baseProjectCost <= 0) {",
     "an unmeasured deal is modelled anyway, producing a negative DSCR"),
    ("src/lib/finance.js", "  const unmeasured = unmeasuredInputs(deal, { countImpossibleZero: false });",
     "  const unmeasured = unmeasuredInputs(deal);",
     "the engine refuses a deliberate zero, making its own guards unreachable"),
    ("src/lib/buyBox.js", "  if (unknown > 0) verdict = 'incomplete';\n  else if (hardFailures.length) verdict = 'fail';",
     "  if (hardFailures.length) verdict = 'fail';\n  else if (unknown > 0) verdict = 'incomplete';",
     "a hard failure outranks an unmeasured criterion again"),
    ("src/lib/rentLift.js", "  const annualGrossGain = u * lift * 12 * realisedOcc;",
     "  const annualGrossGain = u * lift * 12;",
     "occupancy dropped: a potential rent gain reported as a realised one"),
    ("src/lib/rentLift.js", "    annualNetGain = annualGrossGain * (1 - ratio / 100);",
     "    annualNetGain = annualGrossGain;",
     "the expense ratio is not netted, so gross rent is reported as NOI"),
    ("src/lib/rentLift.js", "  if (lift <= 0) {", "  if (false) {",
     "a rent roll above market capitalises a negative lift as a loss"),
    ("src/lib/rentLift.js", "  const cap = capPct === null ? null : capPct / 100;",
     "  const cap = capPct;", "cap rate taken as a decimal when it is percent"),
    ("src/lib/rentLift.js", "  const realisedOcc = occ === null ? 1 : Math.min(1, Math.max(0, occ));",
     "  const realisedOcc = occ === null ? 1 : occ;",
     "occupancy above 100% invents value"),
    ("src/lib/buyBox.js", "  return { key, label, severity, note, threshold: '', test: () => 'reported', format };",
     "  return { key, label, severity, note, threshold: 'any', test: () => 'pass', format };",
     "a reported fact becomes a graded criterion and moves the verdict"),
    ("src/lib/buyBox.js", "    sellerUrgency: (deal.debtAssessment ?? debt)?.urgency ?? null,",
     "    sellerUrgency: (deal.debtAssessment ?? debt)?.urgency ?? 'none',",
     "an unassessed loan reports a comfortable seller"),
    ("src/lib/buyBox.js", "    monthsToMaturity: (deal.debtAssessment ?? debt)?.monthsToMaturity ?? null,",
     "    monthsToMaturity: (deal.debtAssessment ?? debt)?.monthsToMaturity ?? 0,",
     "an undated maturity reports as due now"),
    ("src/lib/existingDebt.js", "reasons: ['No loan terms supplied; seller position not assessed'] };",
     "urgency: 'none', reasons: ['No loan terms supplied'] };",
     "missing loan data reads as 'no urgency' instead of 'unknown'"),
    ("src/lib/existingDebt.js", "  if (String(rateType).toLowerCase() === 'variable') {",
     "  if (false) {", "a floating rate raises no urgency"),
    ("src/lib/existingDebt.js", "  if (interestOnly || !(amortizationYears > 0)) return balance;",
     "  if (!(amortizationYears > 0)) return balance;",
     "an interest-only loan is amortised down, understating the balloon"),
    ("src/lib/existingDebt.js", "amortizingPayment(balance, annualRate / 100, amortizationYears);",
     "amortizingPayment(balance, annualRate, amortizationYears);",
     "percent passed where amortizingPayment wants a decimal rate"),
    (X + "edgar.js", "  if (res.status === 403) {", "  if (false) {",
     "a 403 says nothing about the User-Agent or the network"),
    (X + "edgar.js", "    if (!/@/.test(userAgent)) {", "    if (true) {",
     "a User-Agent that already carries a contact is still blamed"),
    (X + "edgar.js", "    .slice(0, 300);", "    .slice(0, 50000);",
     "a whole SEC page is printed instead of a snippet"),
    (X + "power.js", "    coverage: cell(answered, stated),",
     "    coverage: cell(answered, answered),",
     "coverage resolution divides by what was answered, not by what was stated"),
    (X + "power.js", "    hallucinationRate: cell(hallucination, absent),",
     "    hallucinationRate: cell(hallucination, absent + stated),",
     "hallucination resolution divides by every field, not the absent ones"),
    ("scripts/eval.mjs", "export const mdeFmt = (cell) => (cell === null || cell === undefined ? ' null' : fmt(cell.mde));",
     "export const mdeFmt = (cell) => fmt(cell?.mde ?? 0);",
     "a rate with no denominator prints a resolution of 0.000 instead of null"),
    (X + "power.js", "const pVar = assumed ? p : (p * n + z2 / 2) / (n + z2);",
     "const pVar = p;", "a boundary rate claims perfect sensitivity (MDE 0.000 at 32/32)"),
    (X + "power.js", "if (!Number.isFinite(n) || n <= 0) return null;\n  if (!Number.isFinite(p) || p < 0 || p > 1) throw new Error(`p out of range: ${p}`);",
     "if (!Number.isFinite(n) || n <= 0) return 0;\n  if (!Number.isFinite(p) || p < 0 || p > 1) throw new Error(`p out of range: ${p}`);",
     "an empty set reports a detectable effect of 0 instead of null"),
    (X + "power.js", "  for (let k = Math.floor(d / 2); k >= 0; k--) {",
     "  for (let k = 0; k <= Math.floor(d / 2); k++) {",
     "smallest significant flip returns the largest net difference instead"),
    (X + "power.js", "if (d === 0) return { p: 1, b, c, discordant: 0 };",
     "if (d === 0) return { p: 0, b, c, discordant: 0 };",
     "two identical extractors read as a significant difference"),
    (X + "power.js", "  const lo = Math.max(0, centre - spread);\n  const hi = Math.min(1, centre + spread);",
     "  const lo = p - spread;\n  const hi = p + spread;",
     "the interval leaves [0,1] and stops meaning anything at the edges"),
    (X + "text.js", "if ((text === '%' || text === ')' || text === ')%') && cells.length) {",
     "if (false) {", "percent sign stays detached from its number"),
    (X + "text.js", "s = s.replace(/<ix:header\\b[\\s\\S]*?<\\/ix:header>/gi, '');",
     "", "inline XBRL hidden header leaks into the text"),
    (X + "text.js", "if (page !== 1) throw", "if (false) throw",
     "a citation to a non-existent page reads page 1"),
    (X + "sample.js", ".sort((a, b) => a.key - b.key || (a.name < b.name ? -1 : 1))",
     ".sort(() => 0)", "sample follows listing order instead of the hash"),
    (X + "sample.js", "if (new Set(population).size !== population.length) {",
     "if (false) {", "duplicate subjects accepted"),
    (X + "labels.js", "    if (subject !== drawn[i]) {", "    if (false) {",
     "a chosen subject passes as drawn"),
    (X + "labels.js", "if (!has(truth, name)) problems.push", "if (false) problems.push",
     "a field left unlabelled passes as 'not in document'"),
    (X + "labels.js", "else if (v > 0 && v < 1) bad(", "else if (false) bad(",
     "a percentage written as a fraction passes"),
    (X + "labels.js", "    } else if (parts.some((x) => !text.includes(x))) {", "    } else if (false) {",
     "evidence not found in the document passes"),
    (X + "labels.js", "if (kind === 'enum') return classifyPropertyType(evidence) === value;",
     "if (kind === 'enum') return true;", "type evidence is not checked against the mapping"),
    (X + "edgar.js", "return Array.isArray(items) && items.length > 0",
     "return Array.isArray(items)", "an empty subject list counts as labelled"),
    (X + "schema.js", "if (hits.length >= 2) return 'mixed-use';",
     "if (hits.length >= 3) return 'mixed-use';", "two stated uses no longer map to mixed-use"),
    (X + "score.js", "if (fieldName && fieldByName(fieldName).kind === 'enum') {",
     "if (false) {", "enum citations judged literally"),
    (X + "tableReader.js", "if (dates.length !== 2) return;", "if (dates.length < 1) return;",
     "a lone Schedule III date is guessed into a column"),
    (X + "tableReader.js", "const OCC_EXCLUDE = /leased|per occupied|\\brent/i;", "const OCC_EXCLUDE = /(?!)/;",
     "Percentage Leased read as occupancy"),
    (X + "tableReader.js", "if (locRows.length === 1 && subjectRows.length === 1) {",
     "if (locRows.length >= 1) {", "ambiguous location-only rows joined"),
    (X + "tableReader.js", "if (!out[field]) out[field] = answer;", "out[field] = answer;",
     "a later statement (Schedule III) overrides the primary table"),
    (X + "tableReader.js", "const cell = built < acquired ? dates[0] : dates[1];",
     "const cell = dates[0];", "Schedule III date order ignored"),
    (X + "tableReader.js", "const m = String(s).trim().match(/^(\\d{4})(?!\\s*-\\s*\\d)/);",
     "const m = String(s).trim().match(/^(\\d{4})/);", "a year range read as a single year"),
    # v2: one per defect the v1 holdout found, plus the guards added with them
    (X + "tableReader.js", "return !DATA_NUMBER.test(t) && !BARE_NON_YEAR(t) && !NIL.test(t) && c.text.length < 90;",
     "return !DATA_NUMBER.test(t) && c.text.length < 90;", "a data row of small numbers passes as a header"),
    (X + "tableReader.js", "if (/[\u2014\u2013]\\s*[A-Za-z .']+,\\s*[A-Z]{2}\\s*$|,\\s*[A-Z]{2}(\\s+\\d{5})?\\s*$/.test(t)) return false;",
     "", "a name with a trailing location reads as an address"),
    (X + "tableReader.js", "const cell = row.cells[newest + shift];", "const cell = row.cells[newest];",
     "grouped year columns aligned from the left"),
    (X + "tableReader.js", "const newest = run.reduce((a, b) => (Number(P[b].text) > Number(P[a].text) ? b : a));",
     "const newest = run[run.length - 1];", "the oldest year of a run read instead of the newest"),
    (X + "tableReader.js", "if (t === 'mixed-use') return null;", "",
     "a two-category heading types every row in its table"),
    (X + "tableReader.js", "if ((!names_ && !follows) || PLURAL.test(sent.text)) return;",
     "if (!names_ && !follows) return;", "a price for several properties read as the subject's"),
    (X + "tableReader.js", "if (!/[A-Z][\\w'&-]*\\s$/.test(before) && !/^\\s[A-Z]/.test(after)) return true;",
     "return true;", "a name prefix matches inside a longer property name"),
    (X + "schema.js", "    if (Math.abs(n - value) <= Math.abs(value) * 1e-9) return true;", "",
     "a scaled prose figure ($123.5 million) is called ungrounded"),
    # v3
    (X + "tableReader.js", "let excess = (row.cells.length - subjectIdx) - (hcells.length - propIdx);",
     "let excess = 99;", "footnote cells dropped even where they stand in for a value"),
    (X + "tableReader.js", "if (excess > 0 && i > subjectIdx && /^\\(\\d+\\)$/.test(c.text.trim())) { excess--; return; }",
     "", "an extra footnote cell shifts the row's columns"),
    (X + "tableReader.js", "      if (starters.size !== 1) return;", "",
     "an ambiguous shorter name matches another property's row"),
    (X + "tableReader.js", ".replace(/\\s*\\/\\s*/g, '/')", "",
     "spaces round a slash defeat a name match"),
    (X + "tableReader.js", "const SQFT_EXCLUDE = /\\bper\\b|\\brent\\b|", "const SQFT_EXCLUDE = /\\bper\\b|rent|",
     "a Rentable Square Feet column excluded as rent"),
    (X + "tableReader.js", "  return hcells.findIndex((c) => /\\bname\\b|\\bbuilding\\b|\\bfacility\\b|\\basset\\b/i.test(c.text));",
     "  return -1;", "a table that names properties under Name/Building is not read"),
    # fifth-filing harness
    (X + "schema.js", "|\\bclinics?\\b|\\blaborator(?:y|ies)\\b|\\bcourthouses?\\b|\\bspecialized facilit(?:y|ies)\\b/i;", "/i;",
     "a stated type outside the four categories is labelled not stated"),
    (X + "tableReader.js", "import { classifyPropertyTypeV1 as classifyPropertyType } from './schema.js';",
     "import { classifyPropertyType } from './schema.js';", "a frozen extractor follows the labelling vocabulary"),
    (X + "labels.js", "    } else if (parts.some((x) => !text.includes(x))) {", "    } else if (!text.includes(parts[0])) {",
     "a second evidence fragment is not checked against the document"),
    (X + "labels.js", "        alternateTruth: item.alternateTruth || null,", "        alternateTruth: null,",
     "the alternate labelling is silently dropped"),
    # model-based extractor
    (X + "modelExtractor.js", "citation: at >= 0 ? { page: 1, start: at, end: at + quote.length } : null,",
     "citation: { page: 1, start: 0, end: text.length },", "a quote not in the document still yields a citation"),
    (X + "modelExtractor.js", "  if (record.stopReason === 'refusal') {", "  if (false) {",
     "a refusal is not recorded as one"),
    (X + "modelExtractor.js", "  if (record.servedModel && record.servedModel !== MODEL) {", "  if (false) {",
     "another model's answer is scored as this extractor's"),
    (X + "modelExtractor.js", "  if (!FROZEN_PROMPT_SHA) {", "  if (false) {",
     "the holdout runs before the prompt is frozen"),
    (X + "modelExtractor.js", "cache_control: { type: 'ephemeral' } },", "},",
     "the filing is not cached across a filing's properties"),
    # multi-agent build round 1 (intake, review, schema, verify)
    ("server/src/routes/documents.js", "      if (!isPdfMagic(bytes)) {", "      if (false) {",
     "[intake] Removes the magic-byte check, so a non-PDF sent as application/pdf reaches the parser (caught by 'a non-PDF is"),
    ("server/src/db/migrations/012_deal_documents.sql", "FOREIGN KEY (deal_id, tenant_id)\n    REFERENCES deals (id, tenant_id) ON DELETE CASCADE", "FOREIGN KEY (deal_id)\n    REFERENCES deals (id) ON DELETE CASCADE",
     "[intake] Single-column foreign key: a tenant can attach a document stamped with its own tenant id to another firm's dea"),
    ("server/src/documents/pdfText.js", "const textLayer = pages.some((p) => p.text.trim() !== '') ? 'present' : 'absent';", "const textLayer = 'present';",
     "[intake] No-text-layer detection: a scanned PDF would be reported as having text (caught by 'a PDF with no text layer i"),
    ("server/src/routes/documents.js", "r.post('/', requireRole('analyst', 'vp', 'admin'), pdfBody(),", "r.post('/', pdfBody(),",
     "[intake] Role gate on upload: an ic reader could upload (caught by 'a reader (ic) cannot upload but can list and read')"),
    ("server/src/app.js", "'content-type, x-csrf-token, x-filename'", "'content-type, x-csrf-token'",
     "[intake] CORS allow list loses X-Filename, so the cross-origin SPA's upload preflight fails (caught by 'the CORS prefli"),
    ("src/lib/api.js", "      headers: { 'x-filename': encodeURIComponent(file?.name ?? '') },", "      headers: {},",
     "[intake] Client upload no longer sends the file name, so every real upload is a 400 (caught by the 'uploadDocument post"),
    ("src/lib/ingest/review.js", "const APPLIED = new Set(['confirmed', 'edited']);", "const APPLIED = new Set(['confirmed', 'edited', 'pending']);",
     "[review] appliedValues returns pending (unreviewed) values, so extractions reach deal inputs without a human confirming"),
    ("src/lib/ingest/documentSource.js", "if (e && (e.status === 'confirmed' || e.status === 'edited')) values[name] = e.value;", "if (e && e.status !== 'rejected') values[name] = e.value;",
     "[review] pending values enter the reviewed document-tier listing source as if confirmed"),
    ("src/lib/ingest/documentSource.js", "    sourceKind: 'estimate',", "    sourceKind: 'document',",
     "[review] an unreviewed extraction is ranked as a document and outranks a marketing flyer in mergeListing"),
    ("src/screens/DocumentReview.jsx", "start < 0 || end > text.length || start >= end", "start < 0 || end > text.length",
     "[review] an empty citation span is shown as a grounded citation instead of ungrounded"),
    ("src/screens/DocumentReview.jsx", "disabled={appliedCount === 0 || !onApply}", "disabled={!onApply}",
     "[review] Apply is offered before any value has been confirmed or edited"),
    ("src/screens/DocumentReview.jsx", "  if (noText) {", "  if (false) {",
     "[review] a scanned document with no text layer renders an empty form instead of the extraction-not-possible notice"),
    ("src/screens/DocumentReview.jsx", "key={reviewKey(props.document, props.predictions)} ", "",
     "[review] review state survives a document swap, so a value confirmed on document A shows as confirmed on B and Apply se"),
    ("src/screens/DocumentReview.jsx", "\\u0000${JSON.stringify(predictions ?? {})}", "",
     "[review] a new extraction of the same document keeps confirmations made against the previous extraction's values"),
    ("src/extraction/productExtractor.js", "if (holders.length === 1) {", "if (holders.length >= 1) {",
     "[schema] a quote printed on several pages is cited to the first instead of null"),
    ("src/extraction/productExtractor.js", "if (stated && at(stated) >= 0) {", "if (stated) {",
     "[schema] the model's stated page is believed without finding the quote on it"),
    ("src/extraction/productExtractor.js", "if (record.servedModel !== MODEL) {", "if (false) {",
     "[schema] another serving model's answer is accepted as the product extractor's"),
    ("src/lib/ingest/toDealInputs.js", "if (!APPLIED.has(r.status)) {", "if (false) {",
     "[schema] pending or rejected review values reach the deal patch"),
    ("src/lib/ingest/toDealInputs.js", "exTax = v.operatingExpenses - v.realEstateTaxes;", "exTax = v.operatingExpenses;",
     "[schema] property tax charged twice through operatingExpenseRatio"),
    ("src/extraction/schema.js", "&& Math.abs(pred - truth) <= 0.005 + 1e-9,", "&& Math.abs(pred - truth) <= 0.1,",
     "[schema] interest rate comparator widened from half a basis point to 10 bps"),
    ("src/lib/ingest/toDealInputs.js", "(100 * exTax) / (v.grossPotentialRent * occ)", "(100 * exTax) / v.grossPotentialRent",
     "[schema] operatingExpenseRatio struck on GPR alone, so the engine runs with expenses short by the house vacancy (7 test"),
    ("src/extraction/productExtractor.js", "Number.isFinite(c) && c >= 0 && c <= 1;", "Number.isFinite(c);",
     "[schema] a confidence of 1.7 or -0.2 reaches C2 as a probability"),
    ("src/lib/ingest/toDealInputs.js", "&& value === 0) return 'must be greater than zero';", "&& value === 0) return null;",
     "[schema] a confirmed cap rate or interest rate of 0 is written into the deal patch"),
    ("src/extraction/productExtractor.js", "if (Number.isInteger(document.pageCount) && document.pageCount !== document.pages.length) {", "if (false) {",
     "[schema] a document whose pageCount disagrees with its pages is sent to the model"),
    ("src/extraction/readCheck.js", "const kept = rowCells.map((c, i) => i).filter((i) => !FOOTNOTE.test(rowCells[i].text.trim()));", "const kept = rowCells.map((c, i) => i);",
     "[verify] a footnote cell is not realigned past, so Rosslyn's misread goes unflagged"),
    ("src/extraction/readCheck.js", "  return { verdict: READ.INDETERMINATE, reason: `header \"${label}\" names neither", "  return { verdict: READ.CONSISTENT, reason: `header \"${label}\" names neither",
     "[verify] a header naming nothing in the vocabulary reads as consistent by default"),
    ("src/extraction/readCheck.js", "  if (incompatible) return { verdict: READ.INCONSISTENT,", "  if (false) return { verdict: READ.INCONSISTENT,",
     "[verify] Leased Square Feet passes as size"),
    ("src/extraction/readCheck.js", "if (!incompatible && v.whenTotal && siblings.some((s) => TOTAL.test(s))) incompatible", "if (!incompatible && v.whenTotal) incompatible",
     "[verify] In Service is rejected as size even where no total column exists"),
    ("src/extraction/readCheck.js", "if (parts.length > 1 && onlyCompatible && onlyIncompatible) {", "if (false) {",
     "[verify] a header offering alternatives (Year Built/ Renovated) is judged as a mismatch instead of ambiguous"),
    ("src/extraction/readCheck.js", "out.inconsistentRate = checked === 0 ? null : out.inconsistent / checked;", "out.inconsistentRate = checked === 0 ? 0 : out.inconsistent / checked;",
     "[verify] an unchecked set reports an inconsistent rate of 0 instead of null"),
    # the seller's loan and the rent study, on a screen
    ("src/lib/buyBox.js", "  const measured = measure(deal, { asOf, debt });", "  const measured = measure(deal, { asOf });",
     "[seller ui] evaluate drops the debt assessment again, so the criterion never sees one"),
    ("src/lib/buyBoxView.js", "  const debt = opts.debt ?? deal.debtAssessment ?? (deal.existingDebt",
     "  const debt = opts.debt ?? deal.debtAssessment ?? (false",
     "[seller ui] loan terms keyed on the deal are never assessed"),
    ("src/screens/DealModel.jsx", "      onChange({ ...deal, [nest]: live.length ? next : undefined });",
     "      onChange({ ...deal, [nest]: next });",
     "[seller ui] an emptied loan record reads as a loan described with blanks"),
    ("src/screens/DealModel.jsx", "    const live = Object.entries(next).filter(([, v]) => v !== undefined && v !== '' && v !== null);",
     "    const live = Object.entries(next);",
     "[seller ui] a cleared field leaves the record alive and the seller still assessed"),
    ("src/screens/DealModel.jsx", "  const nest = spec.nest ?? null;", "  const nest = null;",
     "[seller ui] the seller's loan is written to the top level, where nothing reads it"),
    ("src/screens/DealModel.jsx", "    occupancy: 1 - (Number.isFinite(deal.vacancyRate) ? deal.vacancyRate : 0) / 100,",
     "    occupancy: 1,",
     "[seller ui] the rent lift is struck at full occupancy, charging vacant units the increase"),
    # login passwords for the app roles
    ("server/src/db/migrate.js", "  ].filter((r) => r.password !== undefined);",
     "  ];",
     "[db roles] an unset variable reaches ALTER ROLE, so the IAM path loses its credential"),
    ("server/src/db/migrate.js", "    if (password === '') {", "    if (false) {",
     "[db roles] an unsubstituted secret sets an empty password and locks the role out"),
    ("server/src/db/migrate.js", "    if (password.length < 16) {", "    if (false) {",
     "[db roles] a five-character password guards a database on the public internet"),
    ("server/src/db/migrate.js", "      const sql = `ALTER ROLE ${client.escapeIdentifier(role)} WITH LOGIN PASSWORD ${client.escapeLiteral(password)}`;",
     "      const sql = `ALTER ROLE \"${role}\" WITH LOGIN PASSWORD ${client.escapeLiteral(password)}`;",
     "[db roles] a role name from the environment is interpolated into an owner-run ALTER ROLE"),
    # the operator playbook's rules
    ("src/lib/buyBox.js", "      if (exclusiveMax !== null && value >= exclusiveMax) return 'fail';",
     "      if (exclusiveMax !== null && value > exclusiveMax) return 'fail';",
     "[playbook] paying exactly replacement cost passes rule 5"),
    ("src/lib/buyBox.js", "      if (replacement === null || replacement <= 0 || perUnit === null) return null;",
     "      if (replacement === null || perUnit === null) return null;",
     "[playbook] a replacement cost of zero divides into a ratio instead of reading unmeasured"),
    ("src/lib/buyBox.js", "      const annualRent = finite(deal.assumptions?.inPlaceRevenue) ?? finite(deal.grossRevenue);",
     "      const annualRent = finite(deal.grossRevenue) ?? finite(deal.assumptions?.inPlaceRevenue);",
     "[playbook] the 1% rule is measured on potential rent, flattered by the vacancy"),
    ("src/lib/buyBox.js", "    range('rentToPricePct', 'Rent to price (1% rule)', {\n      min: 1, severity: 'soft'",
     "    range('rentToPricePct', 'Rent to price (1% rule)', {\n      min: 1, severity: 'hard'",
     "[playbook] a price sanity check becomes a hard fail"),
    ("src/lib/buyBox.js", "    range('pricePerUnitVsReplacementPct', 'Price vs replacement cost', {\n      exclusiveMax: 100, format: pct,",
     "    range('pricePerUnitVsReplacementPct', 'Price vs replacement cost', {\n      exclusiveMax: 100, severity: 'soft', format: pct,",
     "[playbook] buying above replacement cost is downgraded to a conversation"),
    ("src/lib/finance.js", "  const grossRevenue = Math.max(0, rentRevenue) + otherIncome;",
     "  const grossRevenue = Math.max(0, rentRevenue);",
     "[playbook] other income is keyed and then never collected"),
    ("src/lib/finance.js", "  const otherIncome = Math.max(0, deal.otherIncome ?? 0);",
     "  const otherIncome = deal.otherIncome ?? 0;",
     "[playbook] a negative other income credits a charge as revenue"),
    # opex basis and what stands behind the tax figure
    ("src/lib/finance.js", "  const opexAt = (atFullOccupancy, occ) => (expenseIsActual\n    ? atFullOccupancy\n    : atFullOccupancy",
     "  const opexAt = (atFullOccupancy, occ) => (false\n    ? atFullOccupancy\n    : atFullOccupancy",
     "[basis] a trailing actual expense is discounted for occupancy it already ran at"),
    ("src/lib/finance.js", "  const expenseIsActual = deal.operatingExpenseIsActual ?? trailingBasis;",
     "  const expenseIsActual = deal.operatingExpenseIsActual ?? false;",
     "[basis] a T-12 underwriting is treated as a full-occupancy budget"),
    ("src/lib/finance.js", "    if (propertyTaxInOpex) return 0;", "",
     "[basis] a tax the keyed ratio already carries is billed a second time"),
    ("src/lib/finance.js", "  const inPlaceTax = hasInPlaceIncome && !propertyTaxInOpex",
     "  const inPlaceTax = hasInPlaceIncome",
     "[basis] in-place income is taxed on one convention and stabilised income on another"),
    ("src/lib/finance.js", "        : !(propertyTaxRate > 0) ? 'unstated'", "        : false ? 'unstated'",
     "[basis] a zero tax rate reads as a complete expense load with no tax in it"),
    ("src/screens/DealModel.jsx", "  if (operating.propertyTaxStatus === 'unstated') {", "  if (false) {",
     "[basis] the tile presents a figure with no tax in it as the whole load"),
    ("src/screens/DealModel.jsx", "  if (operating.propertyTaxStatus === 'in-opex') {", "  if (false) {",
     "[basis] a ratio carrying its own tax reads as a ratio excluding tax"),
    # one deal as a file (P6)
    ("src/lib/dealFile.js", "  for (const k of DERIVED_KEYS) delete out[k];", "",
     "[deal file] a cached metric is written into a file that outlives the engine fix"),
    ("src/lib/dealFile.js", "  if (Number(parsed.fileVersion) > DEAL_FILE_VERSION) {", "  if (false) {",
     "[deal file] a file from a newer build is read as though this one understood it"),
    ("src/lib/dealFile.js", "  if (parsed.kind !== DEAL_FILE_KIND) {", "  if (false) {",
     "[deal file] any JSON file at all is accepted as a deal"),
    ("src/lib/dealFile.js", "    if (!TEXT_KEYS.has(key) && NUMERIC_TEXT.test(value.trim())) {",
     "    if (NUMERIC_TEXT.test(value.trim())) {",
     "[deal file] a numeric-looking id or name is silently turned into a number"),
    ("src/lib/dealFile.js", "  const collides = wanted !== null && taken.has(wanted);",
     "  const collides = false;",
     "[deal file] an import overwrites the deal whose id it collides with"),
    ("src/lib/dealFile.js", "    name: collides ? `${incoming.name ?? 'Untitled deal'} (imported)` : incoming.name,",
     "    name: incoming.name,",
     "[deal file] two deals with the same name sit side by side with nothing to tell them apart"),
    ("src/lib/dealFile.js", "  const taken = new Set(existing.map((d) => String(d.id)));",
     "  const taken = new Set(existing.map((d) => d.id));",
     "[deal file] a string id and a numeric id read as different deals, so one overwrites the other"),
    ("src/App.jsx", "    const out = importDeal(deals, deal);", "    const out = { deals, imported: deal, renamed: false, collidedWith: null };",
     "[deal file] the imported deal is never added"),
    # the assumption ledger
    ("src/screens/DealModel.jsx", "          ? (overridden ? 'keyed' : 'keyed, at the firm default')",
     "          ? 'keyed'",
     "[ledger] typing the house number reads the same as not typing anything"),
    ("src/screens/DealModel.jsx", "          : def !== undefined ? 'firm default'",
     "          : def !== undefined ? 'keyed'",
     "[ledger] a firm default is presented as a figure somebody chose"),
    ("src/screens/DealModel.jsx", "        resettable: overridden ? def : null,", "        resettable: def ?? null,",
     "[ledger] a figure sitting at the firm default offers a reset to itself"),
    ("src/screens/DealModel.jsx", "                    onClick={() => onSet(row.spec.f, row.resettable, Boolean(row.spec.assumption))}",
     "                    onClick={() => onSet(row.spec.f, row.resettable)}",
     "[ledger] resetting an assumption writes to the top level, leaving the override running"),
    # the buy box explaining its own grade
    ("src/screens/Pipeline.jsx", "      {(screen.unmeasured ?? []).length > 0 && (", "      {false && (",
     "[box explains] a deal whose returns are withheld says nothing about why"),
    ("src/screens/Pipeline.jsx", "      {screen.verdict === 'incomplete' && (screen.hardFailures ?? []).length > 0 && (",
     "      {false && (",
     "[box explains] a deal that is also outside the box hides its hard failures behind Incomplete"),
    ("src/screens/Pipeline.jsx", "      {screen.verdict === 'incomplete' && (screen.hardFailures ?? []).length > 0 && (",
     "      {(screen.hardFailures ?? []).length > 0 && (",
     "[box explains] a deal that is simply Outside is told it is also outside"),
    # the inputs that had no boxes
    # Re-pointed at the current line. The guard did not go anywhere — the value
    # is read through `stored` now rather than `deal[spec.f]` — but the anchor
    # was never updated, so this mutation had stopped applying and the harness
    # was exiting non-zero on it. That is the harness working as designed ("the
    # code moved; update it here rather than letting a check silently stop
    # checking"), and this is the update.
    ("src/screens/DealModel.jsx", "    const checked = stored ?? spec.default ?? false;",
     "    const checked = stored || spec.default || false;",
     "[deal inputs] an explicit false is discarded on every render"),
    ("src/screens/DealModel.jsx", "    { f: 'name', label: 'Deal name', type: 'text' },", "",
     "[deal inputs] the deal name has no box again, so every prospect reads as Untitled"),
    ("src/screens/DealModel.jsx", "        && d.assessedValue === undefined", "",
     "[deal inputs] the upper-bound warning fires although an assessed value was supplied"),
    ("src/screens/DealModel.jsx", "  if (operating.propertyTaxBasisUnknown) {", "  if (false) {",
     "[deal inputs] a tax figure the engine calls an upper bound is presented as the bill"),
    ("src/screens/DealModel.jsx", "      k: 'Expense ratio, effective', v: pct(operating.effectiveExpenseRatio, 1),",
     "      k: 'Expense ratio, effective', v: pct(deal.operatingExpenseRatio / 100, 1),",
     "[deal inputs] the keyed ratio is shown as the effective one, hiding the whole tax bill"),
    ("src/screens/DealModel.jsx", "    { f: 'inPlaceRevenue', label: 'In-place revenue', unit: '$', assumption: true,",
     "    { f: 'inPlaceRevenue', label: 'In-place revenue', unit: '$',",
     "[deal inputs] in-place revenue is written where the assumptions merge cannot see it"),
    # file I/O: picking a file and handing one back
    ("src/lib/fileIo.js", "    reader.onerror = () => reject(reader.error ?? new Error(`Could not read ${file.name || 'the file'}`));",
     "    reader.onerror = () => resolve('');",
     "[file io] a file that could not be read arrives as an empty file"),
    ("src/lib/fileIo.js", "    reader.onabort = () => reject(new Error(`Reading ${file.name || 'the file'} was cancelled`));",
     "    reader.onabort = () => resolve('');",
     "[file io] a cancelled read arrives as an empty file"),
    ("src/lib/fileIo.js", "    const blob = new Blob([bom ? `\\ufeff${body}` : body], { type });",
     "    const blob = new Blob([body], { type });",
     "[file io] the BOM is dropped, so Excel reads the export as mojibake"),
    ("src/lib/fileIo.js", "      try { window.URL.revokeObjectURL(url); } catch { /* best effort */ }", "",
     "[file io] the object URL is never revoked, pinning every exported blob in memory"),
    ("src/lib/fileIo.js", "    return { ok: false, reason: DOWNLOAD_FAILED };", "    return { ok: true, reason: null };",
     "[file io] a refused download reports success"),
    ("src/screens/LoanWatchlist.jsx", "    input.value = '';", "",
     "[file io] re-picking the same filename after a fix fires nothing"),
    ("src/screens/LoanWatchlist.jsx", "      setFileError(`${file.name || 'That file'} could not be read: ${err.message}`);", "",
     "[file io] a failed read is silent: no rows, no message, no sign anything happened"),
    ("src/screens/LoanWatchlist.jsx", "    setFileError(ok ? null : downloadMessage(reason));", "",
     "[file io] a download the browser refused looks like a button that does nothing"),
    # loan maturity watchlist: research, kept out of underwriting
    ("src/lib/watchlist.js", "  if (!hasSource) {", "  if (false) {",
     "[watchlist] a record with no source reference reads as documented"),
    ("src/lib/watchlist.js", "const sourced = (e) => Boolean(e) && (", "const sourced = (e) => true || (",
     "[watchlist] anything counts as sourced, so hearsay moves dates and removes loans"),
    ("src/lib/watchlist.js", "  const applied = events.filter(sourced);", "  const applied = events;",
     "[watchlist] an unsourced extension moves the current maturity date"),
    ("src/lib/watchlist.js", "  if (date < today) return BUCKET.MATURED;", "  if (date <= today) return BUCKET.MATURED;",
     "[watchlist] a loan maturing on the as-of date reads as already matured"),
    ("src/lib/watchlist.js", "  if (date < sixMonths) return BUCKET.DUE_6M;", "  if (date <= sixMonths) return BUCKET.DUE_6M;",
     "[watchlist] the 6-month mark falls out of the pilot window"),
    ("src/lib/watchlist.js", "  if (date <= eighteenMonths) return BUCKET.DUE_6_18M;", "  if (date < eighteenMonths) return BUCKET.DUE_6_18M;",
     "[watchlist] the 18-month mark falls out of the pilot window"),
    ("src/lib/watchlist.js", "  const release = history.find((e) => e && e.type === EVENT.RELEASE && sourced(e));",
     "  const release = history.find((e) => e && e.type === EVENT.RELEASE);",
     "[watchlist] an unsourced release removes a lead from the list silently"),
    ("src/lib/watchlist.js", "pad(Math.min(d, daysInMonth(ny, nmo)))", "pad(d)",
     "[watchlist] six months from 31 August becomes 3 March, moving the window"),
    ("src/lib/watchlist.js", "      if (!Number.isFinite(units)) return false;", "      if (!Number.isFinite(units)) return true;",
     "[watchlist] a property with no unit count passes a unit filter it was never measured for"),
    ("src/lib/watchlistCsv.js", "    const lineNo = i + 1;", "    const lineNo = i;",
     "[watchlist] a reported row number is one off from the file the user is reading"),
    ("src/lib/watchlistCsv.js", "        reviewStatus: before.reviewStatus,", "        reviewStatus: loan.reviewStatus ?? before.reviewStatus,",
     "[watchlist] an import overwrites the researcher's own review status"),
    ("src/lib/watchlistCsv.js", "      const at = (target.loans || []).findIndex((l) => loanKey(target, l) === lKey);",
     "      const at = -1;",
     "[watchlist] importing the same CSV twice duplicates every loan"),
    ("src/lib/watchlistCsv.js", "        maturityDate: before.maturityDate ?? loan.maturityDate ?? null,",
     "        maturityDate: loan.maturityDate ?? before.maturityDate ?? null,",
     "[watchlist] a conflicting import silently overwrites the stored maturity date"),
    ("src/lib/watchlistStore.js", "const STORAGE_KEY = 'cre-deal-analyzer:watchlist';", "const STORAGE_KEY = 'cre-deal-analyzer:deals';",
     "[watchlist] the watchlist writes over the saved deals"),
    ("src/lib/watchlistStore.js", "      const { evidenceStatus, bucket, loanState: _ls, active, ...rest } = loan;", "      const rest = loan;",
     "[watchlist] a derived status is written to disk and survives a rule change"),
    # debt options: the same deal priced against several term sheets
    ("src/lib/debtOptions.js", "if (!Number.isFinite(sheet.interestRate)) unpriceable.push(UNPRICEABLE.NO_RATE);",
     "if (false) unpriceable.push(UNPRICEABLE.NO_RATE);",
     "[debt options] a term sheet with no rate is priced at the engine's 6.5% house default"),
    ("src/lib/debtOptions.js", "if (!(sheet.loanTerm > 0)) unpriceable.push(UNPRICEABLE.NO_TERM);",
     "if (false) unpriceable.push(UNPRICEABLE.NO_TERM);",
     "[debt options] a term sheet with no amortisation term is priced over the engine's 25 years"),
    ("src/lib/debtOptions.js", "financingCosts: (deal.financingCosts ?? 0) + financingCosts,",
     "financingCosts: (deal.financingCosts ?? 0),",
     "[debt options] the origination fee is computed and then never charged to anyone"),
    ("src/lib/debtOptions.js", "financingCosts: (deal.financingCosts ?? 0) + financingCosts,",
     "financingCosts: financingCosts,",
     "[debt options] the lender's points wipe out the deal's own financing costs"),
    ("src/lib/debtOptions.js", "feeSettled = Math.abs(nextFee - fee) < FEE_TOLERANCE;",
     "feeSettled = true;",
     "[debt options] an unsettled fee fixed point reports as settled"),
    ("src/lib/debtOptions.js", "if (sheet.rateType === RATE_TYPE.FLOATING) notModelled.push(NOT_MODELLED.FLOATING_RATE);",
     "if (false) notModelled.push(NOT_MODELLED.FLOATING_RATE);",
     "[debt options] a floating quote priced at today's index reads as a ten-year return"),
    ("src/lib/debtOptions.js", "const wins = better === 'high' ? o[field] > best[field] : o[field] < best[field];",
     "const wins = o[field] > best[field];",
     "[debt options] the equity axis leads with the MOST expensive option"),
    ("src/lib/debtOptions.js", "const tied = readable.filter((o) => o[field] === best[field]).map((o) => o.key);",
     "const tied = [best.key];",
     "[debt options] a coin-toss between identical quotes is presented as a finding"),
    ("src/lib/debtOptions.js", "const sharedBindingConstraint = priced.length > 1 && bindings.size === 1",
     "const sharedBindingConstraint = bindings.size === 1",
     "[debt options] a lone term sheet reports that every lender is stopped the same way"),
    ("src/lib/debtOptions.js", "comparable: priced.length > 1 && incomparable.length === 0,",
     "comparable: priced.length > 1,",
     "[debt options] a floating snapshot and a ten-year fixed quote are called comparable"),
    # extraction endpoint and live review
    ("server/src/routes/extractions.js", "      } else if (!sameValue(e.value, predicted.value)) {", "      } else if (false) {",
     "[extraction endpoint] a review can 'confirm' a value the model did not extract"),
    ("server/src/routes/extractions.js", "      if (predicted) { bad('a manual entry is only possible where nothing was extracted'); continue; }", "",
     "[extraction endpoint] a manual entry can overwrite an extracted field"),
    ("server/src/routes/extractions.js", "        if (row.review_version !== version) return { conflict: row.review_version };", "",
     "[extraction endpoint] a stale review save overwrites a newer one"),
    ("server/src/routes/extractions.js", "      if (document.textLayer === 'absent') {", "      if (false) {",
     "[extraction endpoint] a scanned PDF is sent to the model"),
    ("server/src/routes/extractions.js", "      if (inFlight.has(docId)) {", "      if (false) {",
     "[extraction endpoint] a double click runs two paid extractions"),
    ("server/src/db/migrations/013_document_extractions.sql", "FOREIGN KEY (document_id, tenant_id)\n    REFERENCES deal_documents (id, tenant_id) ON DELETE CASCADE", "FOREIGN KEY (document_id)\n    REFERENCES deal_documents (id) ON DELETE CASCADE",
     "[extraction endpoint] an extraction can be attached to another firm's document"),
    ("server/src/db/migrations/013_document_extractions.sql", "GRANT UPDATE (review_ct, review_version, reviewed_by, reviewed_at) ON document_extractions TO app_user;", "GRANT UPDATE ON document_extractions TO app_user;",
     "[extraction endpoint] the stored model response becomes editable"),
    ("server/src/middleware/rateLimit.js", "    const unit = keyBy ? keyBy(req) : null;", "    const unit = null;",
     "[extraction endpoint] the extraction limit resets for a firm on every new address"),
    ("src/screens/LiveDocumentReview.jsx", "    if (!ok) {", "    if (false) {",
     "[extraction endpoint] values are applied although the review was not saved"),
    ("src/screens/LiveDocumentReview.jsx", "      if (conflicted.current) return false;", "",
     "[extraction endpoint] saves continue after losing a version conflict"),
    ("src/screens/LiveDocumentReview.jsx", "    if (!deal || deal.id !== dealId) {", "    if (false) {",
     "[extraction endpoint] a document's values are applied to a different deal"),
    ("src/screens/LiveDocumentReview.jsx", "  return { ...base, ...saved };", "  return saved;",
     "[extraction endpoint] a field missing from a saved review drops out of review"),
    ("src/lib/api.js", "err.status === 404 && err.code === 'no_extraction'", "err.status === 404",
     "[extraction endpoint] a missing document reads as 'never extracted'"),
]


def suite_for(path):
    """The suite that can catch a mutation in this file.

    Server mutations need the server's Postgres-backed tests, which need a
    cluster: PGHOST_DIR and PGPORT must be set. Without them a server mutation
    is UNRUN and fails the check. Counting it as caught would be a control
    reporting success without observing anything.
    """
    if path.startswith("server/"):
        if not (os.environ.get("PGHOST_DIR") and os.environ.get("PGPORT")):
            return None
        return (["npm", "test"], ROOT / "server")
    if path.startswith("src/extraction/"):
        return (["npx", "vitest", "run", "src/extraction"], ROOT)
    return (["npx", "vitest", "run"], ROOT)


def run_tests(path="src/extraction/x"):
    suite = suite_for(path)
    if suite is None:
        return None
    cmd, cwd = suite
    r = subprocess.run(cmd, cwd=cwd, capture_output=True, text=True)
    return r.returncode


def main():
    filters = [a for a in sys.argv[1:] if not a.startswith("-")]
    selected = [m for m in MUTATIONS
                if not filters or any(f in m[3] or f in m[0] for f in filters)]
    if filters and not selected:
        print(f"no mutation matches {filters!r}")
        return 2

    if run_tests() != 0 or run_tests("src/x") != 0 or (run_tests("server/x") not in (0, None)):
        print("baseline: tests already fail; fix them before mutating")
        return 2

    caught = survived = stale = unrun = 0
    for path, old, new, what in selected:
        f = ROOT / path
        original = f.read_text()
        n = original.count(old)
        if n != 1:
            print(f"STALE     {path}: pattern found {n} times ({what})")
            stale += 1
            continue
        if suite_for(path) is None:
            print(f"UNRUN     {what}  ({path}: set PGHOST_DIR and PGPORT to a running cluster)")
            unrun += 1
            continue
        try:
            f.write_text(original.replace(old, new))
            code = run_tests(path)
        finally:
            f.write_text(original)
        if code != 0:
            caught += 1
            print(f"caught    {what}")
        else:
            survived += 1
            print(f"SURVIVED  {what}  ({path})")

    total = len(selected)
    scope = f"FILTERED by {filters!r} — {total} of {len(MUTATIONS)}" if filters else f"{total}"
    print(f"\n{caught}/{scope} caught, {survived} survived, {stale} stale, {unrun} unrun")
    return 0 if caught == total else 1


if __name__ == "__main__":
    sys.exit(main())
