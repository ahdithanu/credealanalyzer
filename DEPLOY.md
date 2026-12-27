# Deploying

Four options, cheapest first. Pick by what you need to show.

| | shows | cost | time |
|---|---|---|---|
| **A. Static demo** | the underwriting engine and all seven screens | free | ~5 min |
| **B. Local full stack** | SSO, multi-tenancy, isolation between two firms | free | ~3 min |
| **C. Render** | the same, hosted, with real SSO | free | ~30 min + WorkOS |
| **D. AWS** | the production architecture actually running | ~$200–250/mo | ~40 min |

**A and B together cover almost everything worth showing.** D proves it deploys,
which matters less than it sounds — the architecture is legible from `infra/` and
its tests, and a reviewer is far more likely to click a link than to read a
CloudFormation template.

---

## A. Static demo — a link anyone can click

Single-user mode: no server, no database, no login. Deals live in the browser.
Every screen, the whole engine, the sample portfolio.

```sh
npm ci
npm run build          # Vite; emits ./build
```

`build/` is plain static files with **relative** asset paths, so the same output
works at a domain root or a repo subpath without rebuilding. Drop it anywhere:

```sh
npx vercel deploy --prod build      # or: npx netlify deploy --prod --dir=build
```

For GitHub Pages, push `build/` to a `gh-pages` branch — the relative paths are
why it works under `/credealanalyzer/`.

### Three things about this build that are load-bearing

All three live in `vite.config.js`, not in `package.json`. The frontend used to
be Create React App, where the first two were a `homepage` field and an
environment variable; if you go looking for those, this is where they went.

- **Relative asset paths** come from `base: './'`. Absolute `/assets/…` paths
  404 under a repo subpath, which is the GitHub Pages case above.
- **No inline `<script>` in the built HTML.** The CloudFront distribution's CSP
  has no `'unsafe-inline'` on `script-src`, so one inlined script is a blank
  page and a console error — not a degraded page, a blank one. CRA needed
  `INLINE_RUNTIME_CHUNK=false` to avoid this; Vite emits no runtime chunk, so
  nothing has to be switched off. The thing that would reintroduce it is
  `@vitejs/plugin-legacy`, which injects two inline scripts of its own. CI
  asserts the built HTML on every push rather than trusting any of this.
- **`build/`, not Vite's default `dist/`,** because `Dockerfile.web` copies
  `./build` and the CI assertion greps `build/index.html`.

### The API URL keeps its old name

`REACT_APP_API_URL`, not Vite's `VITE_API_URL`. `vite.config.js` maps the
historical name onto what `src/lib/api.js` reads, so nothing about deploying
this changed when the build system did.

That is deliberate rather than lazy. The variable is already set in
`docker-compose.yml`, in `Dockerfile.web`'s build arg and in whatever pipeline a
deployment has wired up, and an **unset** value is not an error here — it is
single-user mode. A rename would therefore not fail anything. It would build
cleanly, deploy cleanly, and serve an app writing deals to `localStorage` while
the operator believed it was talking to their tenant's database.

---

## B. Local full stack — SSO and tenant isolation, in one command

```sh
docker compose up --build
open http://localhost:3000
```

Two demo firms are seeded. Sign in **in two separate browser windows** (or one
normal and one private — the session is a cookie, so two tabs share it):

| firm | email | organization |
|---|---|---|
| `firm-x` | `analyst@firmx.com` | `org_firm_x` |
| `firm-y` | `analyst@firmy.com` | `org_firm_y` |

Create a deal in one. It does not appear in the other. That is Postgres row
level security, not application code — `server/src/routes/deals.js` contains no
`WHERE tenant_id` predicate anywhere.

**The demonstration worth doing:** sign in with `analyst@firmx.com` against
organization `org_firm_y`. It is refused with `domain_not_verified` — the
backstop against a misconfigured SSO connection dropping an outside address into
a client firm's tenant.

The identity provider here is a fake page that mints an identity from a form
field. That is what makes this runnable with no accounts to create, and it is
why `server/src/config.js` refuses to boot with `NODE_ENV=production` and
`SSO_PROVIDER=stub`.

---

## C. Render — multi-tenant, hosted, free

The same server as B, on the public internet, with real SSO. Two resources:
a free Postgres and a free web service, both described by `render.yaml`.

**Read the free-tier limits in `render.yaml` before you put anything in it.**
The short version: the service sleeps after ~15 minutes idle and costs a cold
start of about a minute on the next request, and **a free Postgres is deleted 30
days after it is created**. This is a pilot, not a home for a client's pipeline.

### What has to be true before a single person can sign in

Four things, and three of them are not in `render.yaml`. In order:

1. The blueprint is applied, so the service and database exist.
2. WorkOS has an organization with a **working SSO connection**, and the three
   `WORKOS_*` values are in Render.
3. `DATABASE_URL` and `AUTH_DATABASE_URL` are composed by hand from the
   passwords Render generated.
4. **A tenant row exists carrying that WorkOS organization id, with a verified
   email domain.** Nothing provisions this automatically. Skip it and a
   correctly configured sign-in fails with `unknown_org` — which reads like a
   WorkOS problem and is not one.

### 1. The service

Either apply the blueprint — **New → Blueprint**, this repository, branch
`claude/enterprise-cre-analyzer-8gd4je`, which creates both resources and asks
for the values marked `sync: false` — or use what is already there:

| | |
|---|---|
| web service | `credealanalyzer-api` (`srv-dcom02vlk1mc73fbcpeg`), virginia, free |
| host | `https://credealanalyzer-api.onrender.com` |
| database | `credealanalyzer-db` (`dpg-dco1kb6c6qcc73eq9bd0-a`), PG16, free, **expires 2027-01-25** |

The service was created with auto-deploy **off** and only the three non-secret
variables set (`NODE_ENV`, `APP_ORIGIN`, `SSO_PROVIDER`). Everything secret is
added in the dashboard rather than from a terminal, so no generated value is
ever typed, pasted or logged anywhere outside Render.

**What its first deploy established.** The Docker build works end to end — clone,
both stages, `npm ci --omit=dev`, the SBOM copy, image push. It then exited 127
on the start command, because `dockerCommand` was `sh -c "npm run migrate &&
exec node src/index.js"` and Render hands that field to a shell of its own, so
the quoted payload arrived as a single command name. `render.yaml` now carries
the bare form, with the observed error written next to it.

**So on an existing service, fix the Docker Command field first.** Settings →
Docker Command:

```
node src/db/migrate.js && exec node src/index.js
```

Not `npm run migrate`: the runtime image no longer contains npm. The container
image scan was red on 36 HIGH/CRITICAL findings that were all inside npm's own
bundled dependencies — none in the app's — so the Dockerfile deletes the package
managers from the final stage. This is the same command the AWS migration task
has always used.

Applying the blueprint instead gets this right from the file.

#### The variables to add

In **Environment**, with Render's own *Generate* button for the four generated
ones — never a value from a terminal:

| key | how |
|---|---|
| `DB_APP_PASSWORD` | Generate |
| `DB_AUTH_PASSWORD` | Generate |
| `SESSION_SIGNING_SECRET` | Generate (config.js refuses under 32 bytes) |
| `LOCAL_MASTER_KEY` | Generate |
| `DATABASE_MIGRATION_URL` | **Add from Database** → `credealanalyzer-db` → Internal Connection String |
| `WORKOS_API_KEY` | step 2 |
| `WORKOS_CLIENT_ID` | step 2 |
| `WORKOS_REDIRECT_URI` | step 2 |
| `DATABASE_URL` | step 3 — composed by hand |
| `AUTH_DATABASE_URL` | step 3 — composed by hand |
| `ANTHROPIC_API_KEY` | optional; unset, the extraction routes refuse rather than guess |

`DATABASE_MIGRATION_URL` is the owner credential and the only one that should
be linked from the database rather than typed. The API never reads it — only
the migration step does.

### 2. WorkOS

**Which WorkOS product: SSO, not AuthKit.** `src/auth/broker.js` calls
`GET /sso/authorize` and `POST /sso/token`, and reads a profile shaped
`{ profile: { organization_id, email, connection_id, ... } }`. The User
Management/AuthKit API returns a different envelope and the parser does not
attempt to read both — deliberately, see the comment on `parseProfile`. If you
configure AuthKit, the handshake fails with `sso_shape`.

In the WorkOS dashboard:

1. **API key** → `WORKOS_API_KEY` (`sk_test_…` while you are piloting).
2. **Client ID** → `WORKOS_CLIENT_ID` (`client_…`).
3. **Redirect URI.** Add, exactly:

   ```
   https://credealanalyzer-api.onrender.com/auth/callback
   ```

   That is the host Render assigned to `credealanalyzer-api` (it appends a
   suffix only when the name is already taken globally; this one was free). The
   path is `/auth` (mounted in `src/app.js`) + `/callback`
   (`src/routes/auth.js`); it is not the SPA origin, which is the usual slip.
   Put the same string in `WORKOS_REDIRECT_URI`.

   Since config.js now *requires* this variable in production and checks that it
   is https and ends in `/auth/callback`, a service with it unset or pointed at
   the SPA refuses to boot instead of failing at someone's first sign-in.

4. **An organization, with an SSO connection that actually completes.** The
   organization id (`org_…`) is what step 4 needs. A WorkOS organization with no
   connection produces an authorize URL that goes nowhere useful.

**There is no email/password fallback here.** Magic-link sign-in exists
(`src/auth/magicLink.js`) but `mailer.js` implements exactly one real provider,
`ses` — so magic link on Render means an AWS account and a verified SES sender
anyway. On a free Render deployment, WorkOS SSO is the only sign-in path that
works, and `config.js` refuses `SSO_PROVIDER=stub` in production.

### 3. The two connection URLs

The one step a blueprint cannot do, because a connection string has to embed a
password that Render mints at apply time. On the service's **Environment** tab,
reveal `DB_APP_PASSWORD` and `DB_AUTH_PASSWORD`, take the host and database name
from the database's **Internal Connection String**, and set:

```
DATABASE_URL       postgres://app_user:<DB_APP_PASSWORD>@<internal-host>/<db>
AUTH_DATABASE_URL  postgres://auth_user:<DB_AUTH_PASSWORD>@<internal-host>/<db>
```

The migration step sets those two role passwords from those two variables on
every deploy (`setRolePasswords` in `src/db/migrate.js`), so the roles and the
URLs stay in step.

**Do not point `DATABASE_URL` at the database owner to get past this.** An owner
silently bypasses its own row-level security policies: every test still passes
except the fourteen in `test/isolation.test.js`, twelve of which fail — and
those are the product. See `server/README.md`.

Now deploy. The start command runs `npm run migrate` before the API
(`render.yaml` explains why it is not `preDeployCommand`, and why `exec` is
load-bearing).

**The failure to expect on a free Postgres:** migration 001 creates `app_user`
and `auth_user`, which needs `CREATEROLE` on the one user Render hands out.
Whether Render grants it is still unverified — the first successful deploy
answers it. The failure was reproduced locally against an owner created
`NOSUPERUSER NOCREATEROLE`, so the log line to look for is exact:

```
applying 001_tenancy.sql
migration 001_tenancy.sql failed: permission denied to create role
```

It fails at the first migration and leaves nothing but an empty
`schema_migrations` table, because `migrate.js` wraps each file in its own
transaction. So this costs nothing and is re-runnable: point
`DATABASE_MIGRATION_URL` at a Postgres that allows role creation and deploy
again. Do not collapse the two roles into one to get past it — that is the one
change that makes every test pass and the product false.

### 4. Onboard the first firm

The step with no automation. `src/admin/tenants.js` is a CLI and not an HTTP
route on purpose: it writes the organization id the login path trusts to decide
which firm a user belongs to, and marks a domain as verified. Its header says
why that should never be reachable from the internet.

Free Render has no shell on the service, so run it from your own machine against
the database's **external** connection string:

1. In the database's **Access Control**, add your current IP.
2. Then, with `DATABASE_MIGRATION_URL` set to the external **owner** string:

   ```sh
   cd server
   npm run tenants -- create --slug firm-x --name "Firm X" --org org_01H…
   npm run tenants -- verify-domain --slug firm-x --domain firmx.com
   npm run tenants -- list
   ```

   `--org` is the WorkOS organization id from step 2. It is `UNIQUE` in the
   schema, so this cannot silently repoint an existing firm's identity provider
   at a different tenant.
3. **Remove your IP from the allowlist again.** An empty allowlist is the
   correct production setting: the service reaches the database over Render's
   private network and needs no external access.

A domain may be verified for exactly one tenant — two firms both claiming
`acme.com` would make the login path's domain check ambiguous, so the second
attempt fails rather than deciding by row order.

### 5. Preflight, before anyone else sees it

```sh
npm run sso:check
```

Everything else about the SSO path is tested against a stub or a fake transport,
which proves this code is self-consistent and proves nothing about WorkOS. This
makes one real call with real credentials and reports what their API actually
returns; with `-- --code=<code from a real browser login>` it does the full
exchange and compares the profile field by field against the parser. Run it
before a client firm's first login, not after.

Then sign in at:

```
https://credealanalyzer-api.onrender.com/auth/start?email=someone@firmx.com
```

`/auth/start` discovers the tenant from the verified domain, so nobody has to
know their organization id.

### If sign-in is refused, the code says which step was missed

`/auth/callback` redirects to the SPA with `?error=<code>`. The ones that map to
a step above:

| code | what to fix |
|---|---|
| `unknown_org` | step 4 — no tenant carries this WorkOS organization id |
| `domain_not_verified` | step 4 — the tenant exists, the email's domain is not verified for it |
| `no_org` | step 2 — the handshake completed without naming an organization |
| `unverified_email` | the IdP completed without asserting an email address |
| `tenant_suspended` | `npm run tenants -- activate --slug firm-x` |
| `bad_state` | a stale or replayed sign-in link; start again |

Every one of these is also a `login.failed` security event with the same code,
so a rise in `domain_not_verified` is visible as a misconfiguration rather than
as users giving up.

**AuthKit configured instead of SSO does not appear in that table.** A response
envelope the parser cannot read is a plain `502` from `/auth/callback`, not a
redirect to the sign-in page — `parseProfile` throws before any `LoginError`
exists, and `/auth/callback` only converts `LoginError`s into `?error=` codes.
Look in the service logs: the message names the top-level keys it actually
received, with no values, which is enough to tell an AuthKit envelope from an
SSO one.

---

## D. AWS

### What you need first

- An AWS account with credentials configured (`aws sts get-caller-identity` works).
- **An ACM certificate** for the API hostname. Required — without one the load
  balancer serves the API over plaintext HTTP and its session cookies with it,
  so the stack refuses to synthesize rather than offer a deployable insecure
  mode.
- A WorkOS account for real SSO (skip for a portfolio deploy; see the note).

### Deploy

```sh
cd infra
npm ci
npx cdk bootstrap                      # once per account/region
npx cdk deploy --all \
  -c apiDomain=api.your-domain.com -c apiCertArn=arn:aws:acm:us-east-1:…:certificate/… \
  -c webDomain=app.your-domain.com -c webCertArn=arn:aws:acm:us-east-1:…:certificate/… \
  -c alertEmail=ops@your-domain.com \
  -c tier=lean            # optional; see Cost below. Default is production.
```

**`webCertArn` must be issued in `us-east-1`**, whatever region you deploy to.
CloudFront reads certificates only from there, and a certificate in the wrong
region fails at deploy with a message that does not say so. `apiCertArn` is the
opposite: it must be in the region the load balancer is in.

DNS is yours: point CNAMEs at the load balancer and CloudFront hostnames from
the stack outputs. CDK deliberately does not create Route53 records, because
that would assume it owns the zone.

`alertEmail` is where the 18 alarms go, and leaving it out is not harmless: the
alarms still deploy and still evaluate, and nobody is told when one fires. AWS
sends a confirmation email that must be clicked before the subscription is
live — an unconfirmed subscription is the same as none. The SNS topic is created
either way, so pointing PagerDuty or Opsgenie at it later is a subscription
rather than a change to the stack.

Email is stated plainly as inadequate for anything real: nobody is woken by it,
and an alarm at 02:00 is discovered at 09:00. See
`docs/runbooks/incident-response.md` for what each alarm means.

### Duo, per customer

Optional and per firm. A firm running Duo SSO — Duo as the SAML identity
provider behind the broker — needs none of this: Duo authenticates them before
the assertion ever reaches us, and enabling the step below would prompt them
twice. This is for the other case, which is the common one: a firm whose
directory is Entra ID or Okta with Duo layered on it, whose assertion does not
reliably carry an MFA claim, and who wants the second factor enforced at our
door rather than taken on trust.

In the customer's Duo Admin Panel they create a **Web SDK** application and give
you three values. The redirect URL they must register is in the stack outputs as
`DuoRedirectUri` — Duo compares it on both the authorize call and the token
exchange, so a mismatch is a login that fails at the last step with an opaque
error.

```sh
cd server
npm run duo -- set --slug acme \
  --api-host api-xxxxxxxx.duosecurity.com \
  --client-id <20 chars> --client-secret <40 chars>

npm run duo -- check  --slug acme     # a real health call to their Duo
npm run duo -- enable --slug acme
```

`set` deliberately does not enable it, and `enable` refuses a configuration that
has never passed `check`. Enabling puts a second factor in front of every user
at that firm; doing it on an unproven credential locks them all out.

The client secret is sealed with `DUO_CONFIG_KEY` (AES-256-GCM, the firm's
tenant id as additional authenticated data) before it touches the database, and
is never printed — `status` reports whether a secret is stored, never what it is.

**Fail mode** is `closed` by default: if Duo cannot be reached, the login does
not happen. Some firms ask for the opposite, because a Duo outage during an
investment committee meeting is a churn event:

```sh
npm run duo -- failmode --slug acme --mode open
```

Understand what that buys and costs. It admits users **only** when Duo is
unreachable — never when Duo was asked and refused — and every such login is
written to the customer's own audit log as `auth.mfa_failopen`, stamped
`duo_failopen` in `sessions.mfa_factor`, and raises the `MfaFailopen` alarm on
the first occurrence.

### Then, once

```sh
# 1. Migrations, as the OWNER credential from Secrets Manager. The API tasks
#    never hold this — an owner bypasses its own row level security policies.
export DATABASE_MIGRATION_URL='postgres://cre_owner:…@…rds.amazonaws.com:5432/cre'
cd server && npm run migrate

# 2. Broker credentials
aws secretsmanager put-secret-value --secret-id <SsoSecretName from outputs> \
  --secret-string '{"WORKOS_API_KEY":"sk_…","WORKOS_CLIENT_ID":"client_…"}'

# 3. Onboard the first firm
npm run tenants -- create --slug acme --name "Acme Capital" --org org_…
npm run tenants -- verify-domain --slug acme --domain acme.com

# 4. Confirm the audit chain verifies on the real database before anyone
#    relies on it. The daily scheduled task does this from here on.
npm run audit:verify

# 5. The SPA
npm run build
aws s3 sync build/ s3://<SpaBucketName from outputs>/ --delete
aws cloudfront create-invalidation --distribution-id <id> --paths '/*'
```

### Before you point a real firm at it: `npm run sso:check`

The SSO path is tested against a stub and a fake transport, which proves our
code is self-consistent and proves nothing about WorkOS. This turns "discovered
by a client firm's first login" into one command:

```sh
cd server
SSO_PROVIDER=workos WORKOS_API_KEY=sk_… WORKOS_CLIENT_ID=client_…   npm run sso:check
```

Without a code it verifies what needs no browser: the credentials are accepted,
the endpoint is where we think it is, and what shape their errors take. It
**requires positive evidence** — a JSON error naming the code as the problem,
which only WorkOS produces. A proxy or WAF answering with HTML is reported as
"this did not come from WorkOS", not as a pass. (An earlier version got that
wrong and printed PREFLIGHT PASSED from behind an egress proxy it never got
through. A preflight that passes when the network is blocked is worse than
none, because someone acts on it.)

To check the response **shape** — the thing that would otherwise surface as a
misleading "your identity provider did not identify your organization" — capture
a real authorization code and pass it:

```sh
npm run sso:check -- --code=<code from the callback of a real sign-in>
```

That does the full exchange and prints the parsed profile field by field, so a
renamed field is visible immediately. Codes are single-use and expire in
minutes; run it straight away.

### Cost, and the two tiers

Two NAT gateways and a Multi-AZ `t4g.medium` RDS instance are the bulk of the
production bill — roughly **$250–300/month** before traffic.

```sh
npx cdk deploy --all -c tier=lean   …        # roughly $50–60/month
```

| | production (default) | lean |
|---|---|---|
| NAT gateways | 2 | **0** |
| API task placement | private subnet, no public IP | **public subnet, public IP** |
| Tasks | 2, autoscaling to 10 | 1, autoscaling to 4 |
| Database | Multi-AZ `t4g.medium`, 100 GB | single-AZ `t4g.micro`, 20 GB |
| Backups | 30 days | 7 days |

**What lean does not give up.** Row level security and the two-role split,
envelope encryption of deal payloads, the WAF and all five rules, IAM database
authentication, every alarm, the audit chain and its daily verification,
TLS-only, deletion protection, `RETAIN` on the database — and the egress-less
data subnet. The database still has no route to anywhere in either tier, which
is the claim the security register actually makes.

**What it gives up**, in full:

1. **The API task runs in a public subnet with a public IP.** That is what
   removes the NAT gateway. It is not reachable from the internet — its security
   group admits the load balancer and nothing else, and `synth.test.js` asserts
   every ingress rule to it comes from a security group rather than a CIDR — but
   it is protected by a security group instead of by having no route. That is a
   weaker position and it is the real trade.
2. **Single-AZ database.** A failover becomes a restore: minutes rather than
   seconds, and the RPO is whatever the last backup holds rather than five
   minutes.
3. **One task.** A deploy is a brief interruption; a crash is an outage until
   ECS replaces it.
4. Smaller instance, less storage headroom, 7-day backups.

Nothing on that list except the first is a security control, and the list is
asserted in `infra/test/synth.test.js` so it cannot quietly grow — the tests
synthesize both tiers and check every other property against both.

**Use lean for a demonstration, a staging environment, or a first customer who
has been told.** If a client firm's deal data is going into it, deploy
`production`: single-AZ means an availability-zone failure is a restore from
backup, and a public task is one security-group mistake from being reachable.

`cdk destroy` will **not** delete the database or the SPA bucket: both are
`RETAIN`, deliberately. Empty and delete them by hand when you actually mean it.
