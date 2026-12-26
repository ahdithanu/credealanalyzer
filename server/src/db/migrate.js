'use strict';

const fs = require('fs');
const path = require('path');
const { Client } = require('pg');

/**
 * Migration runner.
 *
 * Runs as the OWNER of the tables, which is deliberately not the role the
 * application uses: an owner bypasses its own row level security unless the
 * table is FORCEd, and the app must never hold that privilege. Two roles, two
 * jobs — see migrations/001_tenancy.sql.
 *
 * Each file runs once, inside one transaction, recorded in `schema_migrations`.
 * A partially applied migration is the thing this prevents: on failure the
 * whole file rolls back and the version is not recorded, so a re-run starts it
 * cleanly instead of resuming half way.
 */
async function migrate(connectionString, { log = console.log } = {}) {
  // Undefined connectionString is meaningful: pg then reads the PG* variables.
  const client = new Client(connectionString ? { connectionString } : {});
  await client.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version    text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    const dir = path.join(__dirname, 'migrations');
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
    const done = new Set(
      (await client.query('SELECT version FROM schema_migrations')).rows.map((r) => r.version),
    );

    for (const file of files) {
      if (done.has(file)) continue;
      const sql = fs.readFileSync(path.join(dir, file), 'utf8');
      log(`applying ${file}`);
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (version) VALUES ($1)', [file]);
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(`migration ${file} failed: ${err.message}`);
      }
    }
    return files.filter((f) => !done.has(f));
  } finally {
    await client.end();
  }
}

/**
 * Give the login roles a password, where one is supplied.
 *
 * WHY THIS EXISTS. `001_tenancy.sql` creates `app_user LOGIN` with no password,
 * and `002_auth_role.sql` does the same for `auth_user`. That is correct for the
 * two places this has run: locally and in CI the cluster trusts local
 * connections, and on AWS both roles are granted `rds_iam` and the task
 * authenticates with a short-lived token, so no long-lived database credential
 * exists in the image or the environment.
 *
 * It is not correct anywhere else. A managed Postgres that offers neither trust
 * nor IAM — Render, Neon, Fly, most of them — speaks scram-sha-256 and nothing
 * else, and a LOGIN role with no password cannot authenticate at all. The
 * deployment fails at the first request with an error about the password, long
 * after the migrations reported success, and the obvious fix is the disastrous
 * one: point the API at the owner role, which silently bypasses every row-level
 * security policy in the schema.
 *
 * ABSENCE LEAVES THE ROLE ALONE. No variable, no statement — so the IAM path is
 * untouched and this cannot strip a credential that something else manages. It
 * only ever sets.
 *
 * @returns {string[]} the roles whose password was set, for the log. Never the
 *   passwords: this function logs role names and nothing else.
 */
async function setRolePasswords(connectionString, { env = process.env, log = console.log } = {}) {
  const wanted = [
    { role: env.DB_APP_USER || 'app_user', password: env.DB_APP_PASSWORD },
    { role: env.DB_AUTH_USER || 'auth_user', password: env.DB_AUTH_PASSWORD },
  ].filter((r) => r.password !== undefined);

  if (!wanted.length) return [];

  for (const { role, password } of wanted) {
    // An empty variable is the common mistake — a secret that did not get
    // substituted — and `PASSWORD ''` locks the role out with an error that
    // blames the wrong thing. Refused rather than applied.
    if (password === '') {
      throw new Error(`Password for ${role} is empty. Unset the variable to leave the role alone, or give it a value.`);
    }
    if (password.length < 16) {
      throw new Error(`Password for ${role} is ${password.length} characters. A database credential reachable from the public internet needs at least 16.`);
    }
  }

  const client = new Client(connectionString ? { connectionString } : {});
  await client.connect();
  try {
    const set = [];
    for (const { role, password } of wanted) {
      // ALTER ROLE takes neither a bound parameter for the role name nor for the
      // password literal, so both are escaped by pg's own quoting rather than
      // interpolated. A role name from the environment is still input.
      const sql = `ALTER ROLE ${client.escapeIdentifier(role)} WITH LOGIN PASSWORD ${client.escapeLiteral(password)}`;
      await client.query(sql);
      set.push(role);
      log(`set password for ${role}`);
    }
    return set;
  } finally {
    await client.end();
  }
}

module.exports = { migrate, setRolePasswords };

if (require.main === module) {
  /**
   * A URL, or the standard PG* environment variables.
   *
   * `pg` reads PGHOST/PGPORT/PGUSER/PGPASSWORD/PGDATABASE when given no
   * connection string, and that is what the deployed migration task uses: the
   * RDS master credential is a JSON secret, and every way of turning it into a
   * URL puts the password somewhere it should not be — a shell command line, a
   * process argument, a log line. Injecting the fields separately keeps it in
   * the container's environment and nowhere else.
   */
  const url = process.env.DATABASE_MIGRATION_URL || process.env.DATABASE_URL;
  if (!url && !process.env.PGHOST) {
    console.error('set DATABASE_MIGRATION_URL, or PGHOST/PGUSER/PGPASSWORD/PGDATABASE');
    process.exit(1);
  }

  // Retry briefly. The compose healthcheck covers the ordinary case, but a
  // cold volume's first-boot initialisation can still outlast it, and the
  // failure reads as a configuration error rather than a race.
  const attempt = async (left) => {
    try {
      const applied = await migrate(url);
      console.log(applied.length ? `applied ${applied.length}` : 'up to date');
      // After the migrations, because the roles they create are what this sets
      // a password on. Runs on the same owner connection, which holds ADMIN on
      // those roles by virtue of having created them.
      await setRolePasswords(url);
    } catch (e) {
      if (left > 0 && /ECONNREFUSED|starting up|not yet accepting/i.test(e.message)) {
        await new Promise((r) => setTimeout(r, 2000));
        return attempt(left - 1);
      }
      console.error(e.message);
      process.exit(1);
    }
    return undefined;
  };
  attempt(15);
}
