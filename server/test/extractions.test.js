'use strict';

/**
 * Extraction over an uploaded document, and saving its review, over real HTTP
 * and a real Postgres with two tenants signed in.
 *
 * NO MODEL IS CALLED. The Anthropic API is replaced by a fake transport
 * (service._testing.setTransport) that returns hand-written Messages API
 * responses. Those responses are TEST FIXTURES for the server's handling: they
 * quote strings from the fixture PDFs (test/fixtures/pdf.js) so citations can
 * be checked, and no result anywhere in this repository comes from them.
 */

const test = require('node:test');
const assert = require('node:assert');
const { Client } = require('pg');
const { freshDatabase, seedTwoTenants } = require('./helpers');
const fixtures = require('./fixtures/pdf');

process.env.SSO_PROVIDER = 'stub';
process.env.KEY_PROVIDER = 'local';
process.env.LOCAL_MASTER_KEY = 'test-master-key-for-the-extraction-suite-01';

let env, seed, server, base, login, stub, pool, service, config;

const PAGE1 = ['FIXTURE Net Operating Income 1,234,567', 'FIXTURE Cap Rate 6.25%'];
const PAGE2 = ['FIXTURE second page'];
const MODEL = 'claude-opus-5-5';

test.before(async () => {
  env = await freshDatabase('extractions');
  seed = await seedTwoTenants(env.ownerUrl);
  process.env.DATABASE_URL = env.appUrl;
  process.env.AUTH_DATABASE_URL = env.authUrl;
  process.env.DATABASE_MIGRATION_URL = env.migrationUrl;
  process.env.APP_ORIGIN = 'http://localhost:3000';
  login = require('../src/auth/login');
  stub = require('../src/auth/broker').broker();
  pool = require('../src/db/pool');
  service = require('../src/extraction/service');
  config = require('../src/config');
  const { createApp } = require('../src/app');
  server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  service._testing.reset();
  if (server) await new Promise((r) => server.close(r));
  if (pool) { await pool.pool.end(); await pool.authPool.end(); }
  if (env) await env.drop();
});

test.afterEach(() => {
  service._testing.reset();
  config.extraction.apiKey = null;
});

async function signIn(org, email) {
  const begun = await login.begin({ redirectTo: '/' });
  const code = new URL(begun.url).searchParams.get('code');
  stub.__setProfile(code, {
    organizationId: org, email, emailVerified: true, externalId: `idp|${email}`,
    name: 'Test User', connectionId: 'conn', idpName: 'stub',
  });
  const done = await login.complete({ state: begun.state, code, ip: '198.51.100.1' });
  const cookie = `cre_session=${encodeURIComponent(done.token)}`;
  const me = await (await fetch(`${base}/auth/me`, { headers: { cookie } })).json();
  const call = (path, init = {}) => fetch(`${base}${path}`, {
    ...init,
    headers: {
      cookie,
      origin: 'http://localhost:3000',
      ...(init.method && !['GET', 'HEAD'].includes(init.method) ? { 'x-csrf-token': me.csrfToken } : {}),
      ...(init.headers || {}),
    },
  });
  return { call, me };
}

const X = () => signIn('org_x', 'analyst@firmx.com');
const Y = () => signIn('org_y', 'analyst@firmy.com');

async function setRole(tenantId, email, role) {
  await pool.withTenant(tenantId, null, (db) =>
    db.query('UPDATE users SET role = $1 WHERE email = $2', [role, email]));
}

async function superQuery(sql, params) {
  const c = new Client({ connectionString: env.ownerUrl });
  await c.connect();
  try { return await c.query(sql, params); } finally { await c.end(); }
}

async function upload(x, dealId, pdf, filename = 'Fixture.pdf') {
  const r = await x.call(`/api/deals/${dealId}/documents`, {
    method: 'POST', body: pdf,
    headers: { 'content-type': 'application/pdf', 'x-filename': encodeURIComponent(filename) },
  });
  assert.equal(r.status, 201, `upload failed: ${r.status} ${await r.clone().text()}`);
  return r.json();
}

// ── The fake Anthropic transport ────────────────────────────────────────────

const nulls = () => ({ value: null, page: null, quote: null, confidence: null });
function answerText(fields) {
  // Every field the output schema requires, null unless given.
  const names = ['address', 'propertyType', 'squareFeet', 'yearBuilt', 'purchasePrice',
    'netOperatingIncome', 'capRate', 'occupancy', 'units', 'grossPotentialRent', 'operatingExpenses',
    'operatingExpensesIncludeTaxes', 'realEstateTaxes', 'askingPrice', 'loanAmount', 'interestRate',
    'amortizationYears', 'loanTermYears', 'weightedAverageLeaseTerm'];
  return JSON.stringify(Object.fromEntries(names.map((n) => [n, fields[n] || nulls()])));
}

function message({ text, stopReason = 'end_turn', model = MODEL, stopDetails = null }) {
  return {
    id: 'msg_fixture', type: 'message', role: 'assistant', model,
    content: [{ type: 'thinking', thinking: '', signature: 'sig' }, { type: 'text', text }],
    stop_reason: stopReason, stop_details: stopDetails, stop_sequence: null,
    usage: { input_tokens: 1200, output_tokens: 300, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
  };
}

function fakeTransport(respond) {
  const calls = [];
  service._testing.setTransport(async (url, init) => {
    calls.push({ url: String(url), headers: new Headers(init.headers), body: JSON.parse(init.body) });
    const { status = 200, body } = await respond(calls.length);
    return new Response(JSON.stringify(body), {
      status, headers: { 'content-type': 'application/json', 'request-id': 'req_fixture' },
    });
  });
  return calls;
}

const GOOD = answerText({
  netOperatingIncome: { value: 1234567, page: 1, quote: '1,234,567', confidence: 0.9 },
  capRate: { value: 6.25, page: 1, quote: '6.25%', confidence: 0.8 },
  // A quote that is not in the document: kept, shown ungrounded, never hidden.
  occupancy: { value: 95, page: 1, quote: 'Occupancy 95%', confidence: 0.6 },
});

let doc;      // the text fixture on tenant A's deal
let scanned;  // the no-text-layer fixture

test('setup: upload the fixtures', async () => {
  const x = await X();
  doc = await upload(x, seed.a.dealId, fixtures.textPdf([PAGE1, PAGE2]));
  scanned = await upload(x, seed.a.dealId, fixtures.noTextPdf(1), 'Scan.pdf');
  assert.equal(scanned.textLayer, 'absent');
});

const path = (d = doc, deal = seed.a.dealId) => `/api/deals/${deal}/documents/${d.id}/extractions`;

test('without an API key, extraction is 503 extraction_not_configured, and calls nothing', async () => {
  const calls = fakeTransport(() => ({ body: message({ text: GOOD }) }));
  const x = await X();
  const r = await x.call(path(), { method: 'POST' });
  assert.equal(r.status, 503);
  assert.equal((await r.json()).error, 'extraction_not_configured');
  assert.equal(calls.length, 0);
});

test('another firm\'s document is 404 whether or not extraction is configured', async () => {
  const y = await Y();
  for (const key of [null, 'test-key']) {
    config.extraction.apiKey = key;
    const r = await y.call(path(doc, seed.a.dealId), { method: 'POST' });
    assert.equal(r.status, 404, `key ${key}`);
    // Naming my own deal with their document id is still not found.
    const r2 = await y.call(path(doc, seed.b.dealId), { method: 'POST' });
    assert.equal(r2.status, 404);
  }
});

test('a scanned PDF is refused with no_text_layer, before any model call', async () => {
  config.extraction.apiKey = 'test-key';
  const calls = fakeTransport(() => ({ body: message({ text: GOOD }) }));
  const x = await X();
  const r = await x.call(path(scanned), { method: 'POST' });
  assert.equal(r.status, 422);
  assert.equal((await r.json()).error, 'no_text_layer');
  assert.equal(calls.length, 0);
});

test('GET latest before any run is 404 no_extraction, not an empty result', async () => {
  const x = await X();
  const r = await x.call(`${path()}/latest`);
  assert.equal(r.status, 404);
  assert.equal((await r.json()).error, 'no_extraction');
});

let run;
test('a run sends the pre-registered request and returns predictions with located citations', async () => {
  config.extraction.apiKey = 'test-key';
  const calls = fakeTransport(() => ({ body: message({ text: GOOD }) }));
  const x = await X();
  const r = await x.call(path(), { method: 'POST' });
  assert.equal(r.status, 201, await r.clone().text());
  run = await r.json();

  assert.equal(calls.length, 1);
  const sent = calls[0];
  assert.match(sent.url, /\/v1\/messages$/);
  // The configured key is what authenticates, in whichever header this SDK
  // version uses for it (1.x sends Authorization: Bearer).
  const auth = sent.headers.get('x-api-key') || (sent.headers.get('authorization') || '').replace(/^Bearer /, '');
  assert.equal(auth, 'test-key');
  assert.equal(sent.body.model, MODEL);
  assert.equal(sent.body.fallbacks, undefined, 'no refusal fallback');
  assert.equal(sent.body.output_config.format.type, 'json_schema');
  const docBlock = sent.body.messages[0].content[0];
  assert.ok(docBlock.text.includes('1,234,567'), 'the document text is sent');
  assert.deepEqual(docBlock.cache_control, { type: 'ephemeral' });

  assert.equal(run.error, null);
  assert.equal(run.model, MODEL);
  assert.equal(run.servedModel, MODEL);
  assert.match(run.promptSha, /^[0-9a-f]{64}$/);
  assert.equal(run.review, null, 'no review until someone saves one');
  assert.equal(run.reviewVersion, 0);

  // Citations index into the page text they are shown against.
  const full = await (await x.call(`/api/deals/${seed.a.dealId}/documents/${doc.id}`)).json();
  for (const [name, quote] of [['netOperatingIncome', '1,234,567'], ['capRate', '6.25%']]) {
    const c = run.predictions[name].citation;
    assert.ok(c, `${name} located`);
    assert.equal(full.pages[c.page - 1].text.slice(c.start, c.end), quote);
  }
  assert.equal(run.predictions.netOperatingIncome.value, 1234567);
  // The unlocatable quote is kept as an answer with no citation, and listed.
  assert.equal(run.predictions.occupancy.citation, null);
  assert.deepEqual(run.unlocatedQuotes.map((u) => u.field), ['occupancy']);
  // Abstentions are absent, not invented.
  assert.equal(run.predictions.squareFeet, undefined);
});

test('the stored run is sealed: no quote or value is in the clear, and the audit holds counts only', async () => {
  const { rows } = await superQuery('SELECT * FROM document_extractions WHERE id = $1', [run.id]);
  const all = JSON.stringify(rows[0]) + Buffer.from(rows[0].record_ct).toString('latin1');
  assert.ok(!all.includes('1,234,567'), 'quote stored in the clear');
  assert.ok(!all.includes('6.25%'), 'quote stored in the clear');
  const audit = await superQuery(
    "SELECT detail FROM audit_log WHERE action = 'extraction.created' AND subject_id = $1", [run.id]);
  assert.equal(audit.rows.length, 1);
  assert.deepEqual(Object.keys(audit.rows[0].detail).sort(), ['answered', 'documentId', 'error']);
  assert.equal(audit.rows[0].detail.answered, 3);
});

test('GET latest returns the newest run, re-parsed from the stored response', async () => {
  const x = await X();
  const r = await x.call(`${path()}/latest`);
  assert.equal(r.status, 200);
  const got = await r.json();
  assert.equal(got.id, run.id);
  assert.deepEqual(got.predictions, run.predictions);
});

test('a refusal is stored and shown as a run that abstained, with the reason', async () => {
  config.extraction.apiKey = 'test-key';
  fakeTransport(() => ({
    body: message({ text: '', stopReason: 'refusal', stopDetails: { type: 'refusal', category: 'cyber', explanation: null } }),
  }));
  const x = await X();
  const r = await x.call(path(), { method: 'POST' });
  assert.equal(r.status, 201);
  const got = await r.json();
  assert.equal(got.error, 'refusal:cyber');
  assert.deepEqual(got.predictions, {});
});

test('an answer served by another model is not scored as this extractor\'s', async () => {
  config.extraction.apiKey = 'test-key';
  fakeTransport(() => ({ body: message({ text: GOOD, model: 'claude-opus-4-8' }) }));
  const x = await X();
  const got = await (await x.call(path(), { method: 'POST' })).json();
  assert.equal(got.error, 'served-by:claude-opus-4-8');
  assert.deepEqual(got.predictions, {});
});

test('upstream failures are reported and NOT stored as a run', async () => {
  config.extraction.apiKey = 'test-key';
  const x = await X();
  const before = (await superQuery('SELECT count(*)::int AS n FROM document_extractions')).rows[0].n;

  fakeTransport(() => ({ status: 401, body: { type: 'error', error: { type: 'authentication_error', message: 'bad key' } } }));
  let r = await x.call(path(), { method: 'POST' });
  assert.equal(r.status, 503);
  assert.equal((await r.json()).error, 'extraction_misconfigured');

  fakeTransport(() => ({ status: 400, body: { type: 'error', error: { type: 'invalid_request_error', message: 'nope' } } }));
  r = await x.call(path(), { method: 'POST' });
  assert.equal(r.status, 502);
  assert.equal((await r.json()).error, 'extraction_rejected');

  const after = (await superQuery('SELECT count(*)::int AS n FROM document_extractions')).rows[0].n;
  assert.equal(after, before);
});

test('a second extraction of the same document while one is running is 409', async () => {
  config.extraction.apiKey = 'test-key';
  let release;
  const gate = new Promise((r) => { release = r; });
  fakeTransport(async () => { await gate; return { body: message({ text: GOOD }) }; });
  const x = await X();
  const first = x.call(path(), { method: 'POST' });
  // Give the first request time to reach the transport.
  for (let i = 0; i < 50 && !service; i++) await new Promise((r) => setTimeout(r, 10));
  await new Promise((r) => setTimeout(r, 200));
  const second = await x.call(path(), { method: 'POST' });
  assert.equal(second.status, 409);
  assert.equal((await second.json()).error, 'extraction_in_progress');
  release();
  assert.equal((await first).status, 201);
});

test('a reader can read a run but cannot start one or save a review', async () => {
  await setRole(seed.a.tenantId, 'analyst@firmx.com', 'ic');
  try {
    config.extraction.apiKey = 'test-key';
    const calls = fakeTransport(() => ({ body: message({ text: GOOD }) }));
    const x = await X();
    assert.equal((await x.call(path(), { method: 'POST' })).status, 403);
    assert.equal(calls.length, 0);
    assert.equal((await x.call(`${path()}/latest`)).status, 200);
    const put = await x.call(`${path()}/${run.id}/review`, {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ review: {}, version: 0 }),
    });
    assert.equal(put.status, 403);
  } finally {
    await setRole(seed.a.tenantId, 'analyst@firmx.com', 'analyst');
  }
});

// ── Saving a review ─────────────────────────────────────────────────────────

const putReview = (x, review, version, id = run.id) => x.call(`${path()}/${id}/review`, {
  method: 'PUT', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ review, version }),
});

const extracted = (value, status = 'pending', extra = {}) => ({ status, value, original: value, origin: 'extracted', ...extra });

test('a sound review is saved, sealed, versioned and audited', async () => {
  const x = await X();
  const review = {
    netOperatingIncome: extracted(1234567, 'confirmed'),
    capRate: extracted(6.25, 'rejected', { note: 'stated cap rate is on asking price' }),
    occupancy: { status: 'edited', value: 93.5, original: 95, origin: 'extracted' },
    squareFeet: { status: 'edited', value: 48000, original: null, origin: 'manual' },
  };
  const r = await putReview(x, review, 0);
  assert.equal(r.status, 200, await r.clone().text());
  const got = await r.json();
  assert.deepEqual(got.review, review);
  assert.equal(got.reviewVersion, 1);
  assert.ok(got.reviewedAt);

  const { rows } = await superQuery('SELECT review_ct FROM document_extractions WHERE id = $1', [run.id]);
  assert.ok(!Buffer.from(rows[0].review_ct).toString('latin1').includes('stated cap rate'), 'review stored in the clear');
  const audit = await superQuery(
    "SELECT detail FROM audit_log WHERE action = 'extraction.reviewed' AND subject_id = $1", [run.id]);
  assert.deepEqual(audit.rows[0].detail.counts, { confirmed: 1, rejected: 1, edited: 2 });
});

test('a save made from a stale version is 409, and changes nothing', async () => {
  const x = await X();
  const r = await putReview(x, { netOperatingIncome: extracted(1234567, 'rejected') }, 0);
  assert.equal(r.status, 409);
  const body = await r.json();
  assert.equal(body.error, 'review_version_conflict');
  assert.equal(body.currentVersion, 1);
  // run.id is no longer the latest run (later tests added runs), so read it directly.
  const { rows } = await superQuery('SELECT review_version FROM document_extractions WHERE id = $1', [run.id]);
  assert.equal(rows[0].review_version, 1);
});

test('the server refuses reviews that would misstate what the document said', async () => {
  const x = await X();
  const cases = [
    ['confirming a value the model did not extract', { netOperatingIncome: { ...extracted(1234567, 'confirmed'), value: 2000000 } }],
    ['an original that is not the extracted value', { netOperatingIncome: { status: 'confirmed', value: 9, original: 9, origin: 'extracted' } }],
    ['marking an abstained field as extracted', { squareFeet: extracted(48000, 'confirmed') }],
    ['a manual entry where a value was extracted', { capRate: { status: 'edited', value: 7, original: null, origin: 'manual' } }],
    ['a manual entry that is not an edit', { squareFeet: { status: 'confirmed', value: 48000, original: null, origin: 'manual' } }],
    ['an edit with a value of the wrong kind', { netOperatingIncome: { status: 'edited', value: 'a lot', original: 1234567, origin: 'extracted' } }],
    ['an unknown field', { capRateIsh: extracted(6.25) }],
    ['an unknown status', { capRate: extracted(6.25, 'approved') }],
    ['unexpected keys', { capRate: { ...extracted(6.25), source: 'trust me' } }],
    ['a note that is too long', { capRate: extracted(6.25, 'pending', { note: 'x'.repeat(1001) }) }],
  ];
  for (const [why, review] of cases) {
    const r = await putReview(x, review, 1);
    assert.equal(r.status, 422, why);
    assert.equal((await r.json()).error, 'invalid_review', why);
  }
  const noVersion = await x.call(`${path()}/${run.id}/review`, {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ review: {} }),
  });
  assert.equal(noVersion.status, 400);
});

test('another firm cannot read or review this firm\'s extraction', async () => {
  const y = await Y();
  assert.equal((await y.call(`${path()}/latest`)).status, 404);
  const r = await y.call(`${path()}/${run.id}/review`, {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ review: {}, version: 1 }),
  });
  assert.equal(r.status, 404);
  // Their own deal id with this firm's document and run ids: still nothing.
  const r2 = await y.call(`/api/deals/${seed.b.dealId}/documents/${doc.id}/extractions/latest`);
  assert.equal(r2.status, 404);
});

test('malformed ids are 404, not a database error', async () => {
  const x = await X();
  assert.equal((await x.call('/api/deals/not-a-uuid/documents/also-not/extractions/latest')).status, 404);
  assert.equal((await x.call(`/api/deals/${seed.a.dealId}/documents/nope/extractions/latest`)).status, 404);
  const r = await x.call(`${path()}/nope/review`, {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ review: {}, version: 0 }),
  });
  assert.equal(r.status, 404);
});

test('document_extractions has RLS forced, and the app role can change only the review', async () => {
  const { rows } = await superQuery(
    `SELECT relrowsecurity, relforcerowsecurity, pg_get_userbyid(relowner) AS owner
       FROM pg_class WHERE relname = 'document_extractions'`);
  assert.equal(rows[0].relrowsecurity, true);
  assert.equal(rows[0].relforcerowsecurity, true);
  assert.notEqual(rows[0].owner, 'app_user');

  const app = new Client({ connectionString: env.appUrl });
  await app.connect();
  try {
    await app.query('BEGIN');
    await app.query("SELECT set_config('app.current_tenant', $1, true)", [seed.a.tenantId]);
    // The stored model response is immutable once written.
    await assert.rejects(
      () => app.query("UPDATE document_extractions SET model = 'other' WHERE id = $1", [run.id]),
      /permission denied/i,
    );
  } finally {
    await app.query('ROLLBACK').catch(() => {});
    await app.end();
  }
});

test('the database refuses an extraction stamped with my tenant on another firm\'s document', async () => {
  // Tenant B uploads a document; tenant A then names it. Foreign keys bypass
  // RLS, so only the composite key refuses this row.
  const y = await Y();
  const theirs = await upload(y, seed.b.dealId, fixtures.textPdf([['FIXTURE B']]), 'B.pdf');
  const app = new Client({ connectionString: env.appUrl });
  await app.connect();
  try {
    await app.query('BEGIN');
    await app.query("SELECT set_config('app.current_tenant', $1, true)", [seed.a.tenantId]);
    await assert.rejects(() => app.query(
      `INSERT INTO document_extractions (tenant_id, document_id, extractor, model, prompt_sha, record_ct)
       VALUES ($1,$2,'productExtractor','m',$3,'\\x00')`,
      [seed.a.tenantId, theirs.id, 'a'.repeat(64)]), /foreign key/i);
  } finally {
    await app.query('ROLLBACK').catch(() => {});
    await app.end();
  }
});

test('the extraction limiter counts per tenant, not per address', () => {
  const { rateLimit } = require('../src/middleware/rateLimit');
  const limiter = rateLimit({
    name: `extraction-test-${process.pid}`, limit: 1, windowMs: 60_000,
    keyBy: (req) => `tenant:${req.session.tenantId}`,
  });
  const run1 = (ip, tenantId) => {
    let status = 200;
    const res = { status(s) { status = s; return this; }, json() { return this; }, set() { return this; }, setHeader() {} };
    let passed = false;
    limiter({ ip, session: { tenantId }, path: '/x' }, res, () => { passed = true; });
    return passed ? 200 : status;
  };
  assert.equal(run1('198.51.100.1', 'tenant-a'), 200);
  // Same firm from a new address: still limited.
  assert.equal(run1('198.51.100.2', 'tenant-a'), 429);
  // Another firm has its own allowance.
  assert.equal(run1('198.51.100.1', 'tenant-b'), 200);
});
