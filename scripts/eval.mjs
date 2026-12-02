#!/usr/bin/env node
/**
 * Score extractors against the hand-labelled EDGAR corpus.
 *
 *   npm run eval                 # every set, every extractor
 *
 * Sets: `dev` (built against by v1), `holdout` (v1's holdout, then spent as
 * v2's development data), `holdout2` (drawn and labelled after v2 was frozen).
 * `filing5` (12 properties from a fifth REIT 10-K, fetched after v3 was frozen).
 * Only a set an extractor was frozen before is evidence about it.
 *   npm run eval -- --set=dev
 *   npm run eval -- --json       # machine-readable, for diffing runs
 *
 * Refuses to run unless every filing is labelled, every labelled subject is
 * the one the draw put there, every field is labelled explicitly, and every
 * stated value's evidence is found in the document and holds the value. Those
 * checks run on every invocation, not once at labelling time, because the
 * documents are refetched from EDGAR and the converter can change.
 *
 * Read the output as a SET. No extractor is summarised by one number, and the
 * baselines print beside it so that "beats both degenerates" is checked, not
 * asserted. Scores from this corpus are a floor on difficulty, not an estimate
 * of it: see docs/extraction-eval.md for why Schedule III is easier than an OM.
 */

import { readFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { assertLabelled } from '../src/extraction/edgar.js';
import { assertDrawn, assertCompleteLabels, verifyEvidence, corpusItems } from '../src/extraction/labels.js';
import { htmlToText, pageReader } from '../src/extraction/text.js';
import { scoreDocument, scoreCorpus, BASELINES } from '../src/extraction/score.js';
import { FIELD_NAMES } from '../src/extraction/schema.js';
import { extractFromFiling } from '../src/extraction/tableReader.js';
import { extractFromFiling as extractV1 } from '../src/extraction/tableReaderV1.js';
import { extractFromFiling as extractV2 } from '../src/extraction/tableReaderV2.js';
import { MODEL, parseRecord } from '../src/extraction/modelExtractor.js';
import { readConsistency } from '../src/extraction/readCheck.js';
import { rateResolution } from '../src/extraction/power.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CORPUS = join(ROOT, 'corpus/edgar');

const args = process.argv.slice(2);
const flag = (n) => args.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3);
const json = args.includes('--json');
const sets = flag('set') ? [flag('set')] : ['dev', 'holdout', 'holdout2', 'filing5', 'filing6'];

/**
 * The guess the degenerate guesser makes for every field. Constant and
 * genre-typical on purpose; it exists to show what full coverage with no
 * reading costs in hallucinations, not to be right.
 */
export const GUESS_FILLER = {
  address: '1 Main Street',
  propertyType: 'retail',
  squareFeet: 100_000,
  yearBuilt: 1990,
  purchasePrice: 25_000_000,
  netOperatingIncome: 1_500_000,
  capRate: 6.0,
  occupancy: 95.0,
};

const EXTRACTORS = {
  abstainAlways: () => BASELINES.abstainAlways(),
  guessAlways: () => BASELINES.guessAlways(GUESS_FILLER),
  // Frozen copies: v1 as scored at 869c621, v2 as scored at cf32743.
  tableReaderV1: ({ text, subject }) => extractV1(text, subject),
  tableReaderV2: ({ text, subject }) => extractV2(text, subject),
  tableReader: ({ text, subject }) => extractFromFiling(text, subject),
};

function loadCorpus() {
  const manifestPath = join(CORPUS, 'manifest.json');
  if (!existsSync(manifestPath)) throw new Error(`no manifest at ${manifestPath}; run npm run edgar first`);
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  assertLabelled(manifest);

  const texts = {};
  for (const entry of manifest) {
    assertDrawn(entry);
    assertCompleteLabels(entry);
    const path = join(CORPUS, entry.localPath);
    if (!existsSync(path)) {
      throw new Error(`${entry.id}: ${entry.localPath} is missing. The documents are not committed; `
        + `refetch with npm run edgar -- --cik=${Number(entry.cik)} --limit=1`);
    }
    texts[entry.id] = htmlToText(readFileSync(path, 'utf8'));
    verifyEvidence(texts[entry.id], entry);
  }
  return { manifest, texts };
}

function perField(docScores) {
  const out = {};
  for (const name of FIELD_NAMES) {
    out[name] = {};
    for (const d of docScores) {
      const o = d.byField[name].outcome;
      out[name][o] = (out[name][o] || 0) + 1;
    }
  }
  return out;
}

const PREDICTIONS = join(ROOT, 'eval/predictions', `${MODEL}.json`);
function loadPredictions() {
  return existsSync(PREDICTIONS) ? JSON.parse(readFileSync(PREDICTIONS, 'utf8')) : { runs: {} };
}

function run() {
  const { manifest, texts } = loadCorpus();
  const report = {};

  const runs = [];
  for (const set of sets) {
    const items = corpusItems(manifest, { set });
    runs.push([set, items]);
    if (items.some((i) => i.alternateTruth)) {
      runs.push([`${set} (alternate labels)`,
        items.map((i) => ({ ...i, truth: { ...i.truth, ...(i.alternateTruth || {}) } }))]);
    }
  }
  for (const [set, items] of runs) {
    if (!items.length) {
      report[set] = { items: 0, note: 'no labelled items in this set' };
      continue;
    }
    report[set] = { items: items.length, extractors: {} };
    // Model runs are read from the committed response cache, never called
    // here. A run that has not answered every item of a set is reported as
    // not run on it: a partial run scored as if complete is a number over a
    // corpus it skipped.
    const modelRuns = {};
    const modelErrors = {};
    for (const [key, r] of Object.entries(loadPredictions().runs || {})) {
      const missing = items.filter((i) => !r.items[i.id]).length;
      if (missing) {
        report[set].notRun = { ...(report[set].notRun || {}), [`${MODEL}:${key}`]: `${items.length - missing}/${items.length} cached` };
        continue;
      }
      modelErrors[`${MODEL}:${key}`] = {};
      modelRuns[`${MODEL}:${key}`] = ({ text, item }) => {
        const parsed = parseRecord(r.items[item.id], text);
        if (parsed.error) modelErrors[`${MODEL}:${key}`][item.id] = parsed.error;
        return parsed.prediction;
      };
    }

    for (const [name, extract] of Object.entries({ ...EXTRACTORS, ...modelRuns })) {
      const docScores = items.map((item) => {
        const text = texts[item.entryId];
        const predicted = extract({ text, subject: item.subject, item });
        return { item: item.id, predicted, pageText: pageReader(text), ...scoreDocument({ predicted, truth: item.truth, pageText: pageReader(text) }) };
      });
      const corpus = scoreCorpus(docScores);
      report[set].extractors[name] = {
        ...(modelErrors[name] ? { responseErrors: modelErrors[name] } : {}),
        answerAccuracy: corpus.answerAccuracy,
        coverage: corpus.coverage,
        hallucinationRate: corpus.hallucinationRate,
        groundedness: corpus.groundedness,
        groundedChecked: corpus.groundedChecked,
        // Beside groundedness, not inside it: does the cited cell sit under a
        // header that names the field? See docs/read-check.md.
        readConsistency: readConsistency(docScores),
        ece: corpus.calibration.ece,
        calibrationBuckets: corpus.calibration.buckets,
        counts: corpus.counts,
        // How small a change each rate above could have shown. Carried in the
        // report rather than computed at print time so that --json diffs
        // between runs can see it move when the corpus grows.
        resolution: rateResolution(corpus),
        perField: perField(docScores),
        failures: docScores.flatMap((d) => Object.entries(d.byField)
          .filter(([, c]) => !['hit', 'correct_abstention'].includes(c.outcome) || c.grounded === false)
          .map(([field, c]) => ({ item: d.item, field, ...c }))),
      };
    }
  }
  return report;
}

const fmt = (v) => (v === null || v === undefined ? ' null' : v.toFixed(3));
// A resolution of null means the rate had no denominator, so there was nothing
// to resolve. Printed as `null`, never as 0.000, which would claim the set
// could see any change at all.
export const mdeFmt = (cell) => (cell === null || cell === undefined ? ' null' : fmt(cell.mde));

/**
 * The resolution of the metrics line above it, in the same columns.
 *
 * A rate read without this is read as more precise than it is. On this corpus
 * most of these are larger than any version-to-version difference recorded so
 * far, which means those differences are unmeasured rather than small — and
 * putting the two lines adjacent is the only presentation that makes a reader
 * notice before they draw a conclusion.
 */
export function resolutionLine(m) {
  const r = m.resolution || {};
  return `  ${'  resolves >='.padEnd(16)} ${mdeFmt(r.answerAccuracy)}    ${mdeFmt(r.coverage)}    `
    + `${mdeFmt(r.hallucinationRate)}    ${mdeFmt(r.groundedness)}     ---`;
}
const readCells = (r) => `${r.consistent}/${r.inconsistent}/${r.indeterminate}`.padEnd(13)
  + ` ${fmt(r.inconsistentRate)}    | ${r.flagged.hit}/${r.flagged.error}/${r.flagged.hallucination}`;

function print(report) {
  console.log('Floor on difficulty, not an estimate: Schedule III and Item 2 tables are easier than an OM.');
  for (const [set, r] of Object.entries(report)) {
    console.log(`\n=== ${set}: ${r.items} (filing, property) items x ${FIELD_NAMES.length} fields`);
    if (!r.extractors) { console.log(`  ${r.note}`); continue; }
    console.log('  extractor        accuracy coverage halluc.  grounded  ece    | hit err miss hall abst'
      + ' | read ok/bad/?  bad-rate | flagged hit/err/hall');
    for (const [k, v] of Object.entries(r.notRun || {})) console.log(`  ${k}: not run on this set (${v})`);
    for (const [name, m] of Object.entries(r.extractors)) {
      const c = m.counts;
      const errs = Object.keys(m.responseErrors || {}).length;
      if (errs) console.log(`  ${name}: ${errs} response(s) scored as abstention: ${[...new Set(Object.values(m.responseErrors))].join(', ')}`);
      console.log(`  ${name.padEnd(16)} ${fmt(m.answerAccuracy)}    ${fmt(m.coverage)}    ${fmt(m.hallucinationRate)}    ${fmt(m.groundedness)}    ${fmt(m.ece)}  | `
        + `${c.hit} ${c.error} ${c.miss} ${c.hallucination} ${c.correct_abstention}`
        + ` | ${readCells(m.readConsistency)}`);
      console.log(resolutionLine(m));
    }
    const tr = r.extractors.tableReader;
    if (tr) {
      console.log('\n  tableReader by field (hit/error/miss/hallucination/correct_abstention):');
      for (const [field, o] of Object.entries(tr.perField)) {
        console.log(`    ${field.padEnd(20)} ${['hit', 'error', 'miss', 'hallucination', 'correct_abstention'].map((k) => o[k] || 0).join(' / ')}`);
      }
      console.log('\n  tableReader failures:');
      for (const f of tr.failures) {
        console.log(`    ${f.outcome.padEnd(13)} ${f.field.padEnd(18)} got ${JSON.stringify(f.predicted)} want ${JSON.stringify(f.truth)}`
          + `${f.grounded === false ? ' [UNGROUNDED]' : ''}  ${f.item.split('#')[1]}`);
      }
    }
  }
}

// Guarded so this module can be imported for what it exports — the resolution
// line below is asserted by a test, which is the only way its formatting gets
// checked on a machine that cannot reach EDGAR to run the eval itself.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const report = run();
    if (json) console.log(JSON.stringify(report, null, 2));
    else print(report);
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
