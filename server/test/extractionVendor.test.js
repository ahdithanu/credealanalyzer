'use strict';

/**
 * The server's copy of the product extractor must be exactly what
 * scripts/vendor-extraction.mjs writes from the current src/extraction/.
 *
 * The server cannot import the root src/ (its image is built from ./server),
 * so it carries a generated copy. Without this test, editing the extractor's
 * prompt in src/ would leave the server asking the old question while the
 * review screen parsed answers to the new one. Run in the repository and in
 * CI, where src/ exists; inside the server image there is no src/ and no test
 * run, so there is nothing to compare against.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
const SCRIPT = path.join(ROOT, 'scripts', 'vendor-extraction.mjs');

test('the vendored extractor matches src/extraction exactly', async (t) => {
  if (!fs.existsSync(SCRIPT)) {
    t.skip('no repository checkout around the server (image build): nothing to compare');
    return;
  }
  const { SOURCES, OUT, vendored } = await import(SCRIPT);
  for (const name of SOURCES) {
    const source = fs.readFileSync(path.join(ROOT, 'src', 'extraction', name), 'utf8');
    const copy = fs.readFileSync(path.join(OUT, name.replace(/\.js$/, '.mjs')), 'utf8');
    assert.equal(copy, vendored(source, name),
      `server/src/extraction/vendor/${name.replace(/\.js$/, '.mjs')} is stale: run npm run vendor-extraction`);
  }
});

test('the server asks the same question the review screen parses answers to', async (t) => {
  if (!fs.existsSync(SCRIPT)) {
    t.skip('no repository checkout around the server: nothing to compare');
    return;
  }
  const server = await import('../src/extraction/vendor/productExtractor.mjs');
  const client = await import(path.join(ROOT, 'src', 'extraction', 'productExtractor.js'));
  assert.equal(server.productPromptSha(), client.productPromptSha());
});
