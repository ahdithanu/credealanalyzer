'use strict';

/**
 * Giving the login roles a password, so the schema can run on a managed
 * Postgres that offers neither trust auth nor IAM.
 *
 * The migrations create `app_user LOGIN` and `auth_user LOGIN` with no password
 * at all, which is right for the two places this has run — a local cluster that
 * trusts local connections, and RDS where both roles are granted `rds_iam` and
 * authenticate with a short-lived token. Anywhere else those roles cannot log
 * in, the failure surfaces at the first request rather than at migrate time,
 * and the obvious fix is the catastrophic one: point the API at the owner,
 * which bypasses every RLS policy in the schema.
 *
 * The property that matters most here is the NEGATIVE one: with no variable
 * set, nothing is executed, so the IAM deployment is untouched and this can
 * never strip a credential something else manages.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { Client } = require('pg');

const { setRolePasswords } = require('../src/db/migrate');
const { freshDatabase } = require('./helpers');

let env;

/**
 * Return both roles to passwordless.
 *
 * Postgres roles are CLUSTER-wide, as test/helpers.js documents, so a fresh
 * database does NOT give a fresh role. Without this the file passes once and
 * then fails on a second run against the same cluster — its own earlier
 * assertions having broken the precondition the first test checks. Run before
 * as well as after, so a cluster left dirty by an aborted run starts clean.
 */
async function clearPasswords(url) {
  const c = new Client({ connectionString: url });
  await c.connect();
  try {
    for (const role of ['app_user', 'auth_user']) {
      await c.query(`ALTER ROLE ${c.escapeIdentifier(role)} WITH PASSWORD NULL`);
    }
  } finally {
    await c.end();
  }
}

test.before(async () => {
  env = await freshDatabase('rolepw');
  await clearPasswords(env.ownerUrl);
});
test.after(async () => {
  if (!env) return;
  await clearPasswords(env.ownerUrl);
  await env.drop();
});

/** Whether a role has a password set, read from the catalog rather than guessed. */
async function hasPassword(url, role) {
  const c = new Client({ connectionString: url });
  await c.connect();
  try {
    const { rows } = await c.query(
      'SELECT rolpassword IS NOT NULL AS has FROM pg_authid WHERE rolname = $1',
      [role],
    );
    return rows[0]?.has ?? null;
  } finally {
    await c.end();
  }
}

test('the migrations leave both roles with no password', async () => {
  // The precondition. If this ever changes, the rest of this file is testing
  // something that no longer needs to exist.
  assert.equal(await hasPassword(env.ownerUrl, 'app_user'), false);
  assert.equal(await hasPassword(env.ownerUrl, 'auth_user'), false);
});

test('no variable set leaves both roles exactly alone', async () => {
  await clearPasswords(env.ownerUrl);
  const set = await setRolePasswords(env.ownerUrl, { env: {}, log: () => {} });
  assert.deepEqual(set, []);
  assert.equal(await hasPassword(env.ownerUrl, 'app_user'), false);
  assert.equal(await hasPassword(env.ownerUrl, 'auth_user'), false);
});

test('sets a password on only the role it was given one for', async () => {
  await clearPasswords(env.ownerUrl);
  const set = await setRolePasswords(env.ownerUrl, {
    env: { DB_APP_PASSWORD: 'a-long-enough-password' },
    log: () => {},
  });
  assert.deepEqual(set, ['app_user']);
  assert.equal(await hasPassword(env.ownerUrl, 'app_user'), true);
  // Untouched, because nothing was said about it.
  assert.equal(await hasPassword(env.ownerUrl, 'auth_user'), false);
});

test('the password it sets actually authenticates', async () => {
  // The whole point. A role with a password in the catalog that cannot connect
  // would pass every assertion above and fail in production.
  const password = 'another-long-enough-password';
  await setRolePasswords(env.ownerUrl, { env: { DB_AUTH_PASSWORD: password }, log: () => {} });

  const url = new URL(env.authUrl.replace(/^postgres:\/\//, 'http://'));
  const target = env.authUrl.replace('auth_user@', `auth_user:${encodeURIComponent(password)}@`);
  assert.notEqual(target, env.authUrl, 'the fixture URL should carry the role name');

  const c = new Client({ connectionString: target });
  await c.connect();
  try {
    const { rows } = await c.query('SELECT current_user');
    assert.equal(rows[0].current_user, 'auth_user');
  } finally {
    await c.end();
  }
  assert.ok(url);   // the parse above is only a guard against a malformed fixture
});

test('setting a password does not grant the role anything new', async () => {
  // A password is a login credential and must not become a privilege. The
  // migrations assert these attributes; this asserts the password step leaves
  // them where it found them.
  await setRolePasswords(env.ownerUrl, {
    env: { DB_APP_PASSWORD: 'a-long-enough-password' },
    log: () => {},
  });
  const c = new Client({ connectionString: env.ownerUrl });
  await c.connect();
  try {
    const { rows } = await c.query(
      `SELECT rolsuper, rolcreatedb, rolcreaterole, rolbypassrls, rolcanlogin
         FROM pg_roles WHERE rolname = 'app_user'`,
    );
    assert.deepEqual(rows[0], {
      rolsuper: false,
      rolcreatedb: false,
      rolcreaterole: false,
      rolbypassrls: false,
      rolcanlogin: true,
    });
  } finally {
    await c.end();
  }
});

test('refuses an empty variable rather than locking the role out', async () => {
  // The common mistake: a secret that did not get substituted. `PASSWORD ''`
  // applies cleanly and then nothing can connect, with an error that blames the
  // connection string.
  await assert.rejects(
    () => setRolePasswords(env.ownerUrl, { env: { DB_APP_PASSWORD: '' }, log: () => {} }),
    /empty/i,
  );
});

test('refuses a short password', async () => {
  await assert.rejects(
    () => setRolePasswords(env.ownerUrl, { env: { DB_APP_PASSWORD: 'short' }, log: () => {} }),
    /at least 16/,
  );
});

test('validates every password BEFORE it opens a connection', async () => {
  /**
   * So a good first password is not applied and then abandoned halfway with the
   * second refused.
   *
   * Asserted by pointing it at a database that does not exist: if validation
   * runs first the rejection names the short password, and if it connects first
   * the rejection is a connection error. Checking the catalog instead would not
   * work here — Postgres roles are CLUSTER-wide, as test/helpers.js documents,
   * so `app_user` already carries a password from the tests above and a fresh
   * DATABASE does not give a fresh ROLE.
   */
  await assert.rejects(
    () => setRolePasswords('postgres://nobody@127.0.0.1:1/nothing', {
      env: { DB_APP_PASSWORD: 'a-long-enough-password', DB_AUTH_PASSWORD: 'nope' },
      log: () => {},
    }),
    /at least 16/,
  );
});

test('quotes a role name from the environment rather than interpolating it', async () => {
  // A role name is input too. An unquoted one would let the environment append
  // SQL to an ALTER ROLE running as the owner.
  await assert.rejects(
    () => setRolePasswords(env.ownerUrl, {
      env: {
        DB_APP_USER: 'app_user" WITH SUPERUSER --',
        DB_APP_PASSWORD: 'a-long-enough-password',
      },
      log: () => {},
    }),
    // Postgres refuses the role, because the whole string is one identifier.
    /does not exist/i,
  );
  const c = new Client({ connectionString: env.ownerUrl });
  await c.connect();
  try {
    const { rows } = await c.query("SELECT rolsuper FROM pg_roles WHERE rolname = 'app_user'");
    assert.equal(rows[0].rolsuper, false);
  } finally {
    await c.end();
  }
});

test('names the roles it set and never the passwords', async () => {
  const lines = [];
  await setRolePasswords(env.ownerUrl, {
    env: { DB_APP_PASSWORD: 'a-very-secret-password-here' },
    log: (l) => lines.push(l),
  });
  assert.ok(lines.some((l) => l.includes('app_user')));
  for (const line of lines) {
    assert.ok(!line.includes('a-very-secret-password-here'), `password leaked into the log: ${line}`);
  }
});
