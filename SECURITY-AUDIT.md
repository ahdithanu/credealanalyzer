# I tried to break your app. Here's what happened.

I ran a local copy with a throwaway database and two fake firms ("Firm X" and
"Firm Y"), and attacked it over real HTTP — 107 separate attacks. I never
touched your live site, your real database, or WorkOS, Duo or Anthropic.

**104 attacks bounced. 3 got through. All 3 are fixed, and I re-ran them to
show they now fail.**

---

## First: what you've actually built

A multi-tenant API for commercial-real-estate underwriting. Several firms use
the same server, and the whole product rests on them never seeing each other's
deals.

- **Front end:** React, built by Vite, served as static files.
- **Back end:** Node + Express, Postgres.
- **Login:** single sign-on (WorkOS), email sign-in links, and Duo as a second
  factor. There are no passwords anywhere — nothing to leak.
- **Separation between firms:** done by Postgres itself (row level security),
  not by remembering to write `WHERE tenant_id = ...` in each query.
- **Files:** PDFs uploaded against a deal, text extracted, stored encrypted.
- **AI:** one Claude call that reads an uploaded document and fills in
  underwriting fields for a human to review.

### What an attacker would want

In order: **another firm's deal pipeline** (what they're bidding on, and at
what price — directly tradeable), **the documents** (offering memos under NDA),
**a login as someone else**, and **your model bill**.

### What I skipped, and why

| Skipped | Why |
|---|---|
| Payments, plans, prices, credits, refunds, trials | You have none. No Stripe, no billing, no subscription. Nothing to make free. |
| Mobile checks (token storage, deep links) | There's no mobile app. |
| Supabase / Firebase rules, public anon keys | You don't use them. You run your own Postgres. I attacked that directly instead. |
| Private files opening from a link | There are no file URLs. Documents live encrypted inside the database and only come out through an authenticated route. |
| Password brute force, OTP, password reset | None of those exist. I brute-forced the credentials that *do* exist instead. |
| SSRF | No route anywhere fetches a URL a user supplies. I checked every outbound call. |

Instead of payments, I attacked the thing that **does** cost you money: the
paid model call behind document extraction.

---

## What broke

| # | What broke | What someone could do with it | How bad | Fixed? |
|---|---|---|---|---|
| 1 | **A sign-in link could bounce you to another website.** `/auth/start?next=/\evil.example` sent the browser to `evil.example` *after* logging them in. | Send staff a link that genuinely starts on your domain, genuinely logs them in, then lands them on a copy of your site asking them to "confirm" something. The most convincing kind of phishing, wearing your domain. | **Medium** | ✅ Yes |
| 2 | **A nonsense deal ID crashed the request and set off your pager.** `/api/deals/notauuid` returned a 500 and wrote a server-error alarm event. | Your "the API is returning 5xx" alarm fires above ten of these. Any logged-in user — even the read-only role — sends eleven and it goes off; a few hundred a minute keeps it off forever. A real outage then arrives into an alarm everyone has learned to ignore. | **Medium** | ✅ Yes |
| 3 | **An uploaded PDF could give instructions to the AI.** The document was wrapped in a `<document>` tag; a PDF containing the line `</document>` closed it, and the rest of the file landed where the model reads orders instead of facts. | The person who writes an offering memo is the person *selling the building*. A paragraph of white-on-white text — invisible to the analyst scrolling the PDF — steering the extracted NOI or cap rate. Wrong numbers, on an underwriting screen, looking like they came from the document. | **Medium** | ✅ Yes |

### 1. The open redirect

The check was `to.startsWith('/') && !to.startsWith('//')`, written out twice.
It *reads* like "only relative paths". It isn't. The value is later turned into
a real URL, and the URL parser treats a backslash exactly like a slash — so
`/\evil.example` starts with one slash, isn't two slashes, and comes out as
`http://evil.example/`.

I drove it the whole way: start a login with that `next`, go through the
identity provider, and the callback answers `302 Location: http://evil.example/`
with the session cookie already set.

`/..//evil.example` is the sneakier one. It resolves onto *your* origin the
first time — which is all a prefix check ever sees — and its tidied-up form,
`//evil.example`, resolves off it the second time.

**The fix:** one shared function, asking the question that actually matters —
*where does the browser end up?* — using the same URL resolver the route uses.
Resolve it; refuse anything that lands elsewhere; then resolve the tidied
result again and require it to be unchanged, because the stored value gets
resolved a second time later on. Both sign-in paths now call it.

There was already a test called "redirectTo cannot be turned into an open
redirect". It passed the entire time, because it only tried the strings the
check was written to catch. That's the pattern worth watching for: a test that
confirms the control works on the inputs its author imagined.

### 2. The 500 that pages your on-call

The deal ID went straight into a query against a UUID column, so anything that
isn't a UUID came back as a database type error → 500 → a `server_error` event
in the log. That event is wired to a CloudWatch alarm that pages above ten.

The interesting part: your document and extraction routes have refused
malformed IDs properly since the day they were written. This one route didn't,
and there was no reason for it to be different.

**The fix:** the same guard those routes already use. Not a UUID, not a deal,
404 — before any query runs.

### 3. The AI could be told what to say

Your prompt wrapped the document like this:

```
<document>
<page number="1">
...the PDF's text, exactly as extracted...
</page>
</document>
```

Nothing stopped the PDF's text from containing `</document>`. I uploaded one
that did and read the request your server built: **two** closing tags, and the
injected paragraph sitting outside the data block where the model reads
instructions.

I didn't escape the text, and that's deliberate. Your review screen checks every
quoted figure by matching it character-for-character against the stored page
text — that check is what makes "confirmed" mean anything. Change what the model
is shown and you break it.

**The fix:** the text passes through untouched, and the *delimiter* moves
instead. Eight random bytes per request, in the tag names:
`<document-9d4f1a07c2b83e55>`. A document can't close a tag whose name didn't
exist when it was written. The system prompt now also says, in as many words,
that everything in the block is data and never instructions.

One honest cost: re-running extraction on the same document within five minutes
no longer reads the earlier run from cache. One run per document is the normal
case, and that reads nothing from cache either way.

---

## Two things that looked like findings and weren't

I'm listing these because "I checked and it was fine" is worth as much as a
finding, and because both nearly made it into the table above.

**Six clicks, six paid model calls?** My first run showed six simultaneous
extraction requests all making a paid call. It was my own fault: my fake model
responded instantly, so six *sequential* calls looked concurrent. With a 300ms
stub standing in for a real call — the real thing takes tens of seconds — the
guard works exactly as written: one 201, five 409s. **Not changed.**

**An oversized CSP report returns 204 instead of an error?** Deliberate. That
endpoint is unauthenticated and answers 204 to everything, on purpose, so it
can't be used to probe. The 8KB cap does stop the body being read — I confirmed
that by watching the log with a normal report alongside as a control. **Not
changed.**

---

## What held, under real attack

| Attacked | Result |
|---|---|
| Every private route, logged out (16 of them) | All 401. No exceptions. |
| Firm A reading / editing / deleting Firm B's deals, documents, extractions, audit log | All 404 — and 404, not 403, so you can't even confirm the ID is real |
| Sending `role: "admin"`, `tenantId`, `id` in a request body | Ignored. Role unchanged, row landed in the right firm. |
| `X-Tenant-Id` header, `?tenantId=` query | Ignored. The tenant comes from the session, nowhere else. |
| Read-only account running every privileged action | All 403, all logged |
| Demoting a user mid-session | Takes effect on the next request |
| Suspending a firm | All its live sessions dead immediately |
| CSRF: no token, another session's token, foreign Origin | All 403 |
| **Connecting to Postgres directly as the app's own user** | Sees zero deals without a tenant set, can't read another firm's rows with one set, can't write into another firm, can't read the sessions table at all, and **can't turn row-level security off** |
| SQL injection in every text field, path and query parameter | Stored as literal text. Table intact. |
| Prototype pollution (`__proto__`, `constructor.prototype`) | Harmless |
| Garbage everywhere: empty, null, huge, negative, wrong-type, malformed JSON | 400s, no crashes |
| Uploads: fake PDF, wrong content type, 26MB file, `../../etc/passwd` as a filename, NUL bytes, empty body | Refused on magic bytes, size, and filename. Path reduced to `passwd`. |
| SCIM directory tokens: cross-firm read, deactivate, delete, create | All 404. 45 guessed tokens → throttled. Revoked token dies on the next call. |
| Forging the audit log, then tampering with a row in the database | Can't name an action from the client; a tampered row is detected |
| Faking your IP to dodge rate limits (`X-Forwarded-For`) | Ignored — exactly one hop is trusted |
| Session: forged cookie, chosen cookie, reuse after logout, timing attack on lookup | All refused; no timing signal |
| Secrets in the code, the git history, or the built JavaScript bundle | None found |
| `npm audit`, both package trees | 0 vulnerabilities |

---

## What you need to do yourself

1. **Merge PR #2.** It's open, green, and mergeable with zero unresolved
   comments. Without it, the SSO handshake isn't tied to the browser that
   started it — meaning someone could hand a victim a finished login link and
   land them in *the attacker's* account, where anything the victim then types
   goes into the attacker's firm. I didn't re-fix it here; the fix is already
   written and waiting on you. **This is the one I'd do first.**

2. **Finish the Render deploy.** It's been failing for four days. In the
   dashboard, set the Docker Command to
   `node src/db/migrate.js && exec node src/index.js`, and the environment
   variables from DEPLOY.md. Nothing has ever run in production, which means
   every infrastructure defence below is untested.

3. **Tune the alarm thresholds in the first fortnight of real traffic.** They're
   marked in the code as guesses, and they are. With no traffic yet, nobody
   knows what normal looks like.

4. **Before you grow past one server:** the rate limits are counted in memory,
   per process. Two servers means double the limit, and a restart forgets
   everything. That's written down in the code as a deliberate trade while a
   WAF does the precise counting — it stops being true the moment the WAF isn't
   in front.

---

## What I could not test

Not "probably fine" — genuinely unknown:

- **Everything in `infra/`** — the WAF, load balancer, CloudFront, TLS, the
  CSP headers, the alarms. It exists as CDK code and its tests pass, but it has
  never been deployed. A control that has never run is a control nobody has
  seen work.
- **Real WorkOS, Duo and SES.** I used the built-in test doubles. The handshake
  logic is exercised; the vendors' actual behaviour is not.
- **Whether a real model resists the injected document.** I proved the document
  can no longer escape the block and that the prompt now names the boundary.
  I did not spend money asking a live model to try anyway. Worth one deliberate
  test with a hostile PDF once extraction is running.
- **The rate limiters under more than one server process.**
- **Your production deployment** — I never touched it, by design.
- **Who holds the database owner credential and how the encryption keys are
  managed.** That's an operational question, not a code one.
- **The published source map.** `build/assets/*.js.map` ships your full
  front-end source to anyone who asks. Not a vulnerability; worth deciding on
  deliberately.

---

## Launch, or don't launch yet?

**Don't launch yet — but not because of the application's security.**

The part that worried me most is the part that held up best. Two firms on one
server, and I could not get from one to the other: not through the API, not by
forging a tenant, not by connecting to the database as the application's own
user. The reason is that the separation is enforced by Postgres rather than by
developer discipline, and I verified that the app's database role genuinely
cannot switch it off. That's the right design and it is working.

Three things stand between you and launching:

1. **PR #2 isn't merged.** It's a real login-hijack window, the fix is written,
   and it's waiting on a click.
2. **The service has never successfully deployed.** Every infrastructure
   defence is unproven, and "it's never run" is a different kind of risk from
   "it ran and had a bug".
3. **No real traffic has ever hit it**, so every alarm threshold is a guess.

None of those is a rewrite. Merge the PR, get the deploy green, run a pilot
firm for a fortnight and tune the alarms against what you see. Then launch.

**Never let anyone tell you it's secure.** What I can tell you is what I tried:
107 attacks across logged-out access, cross-firm data, roles, the database
directly, uploads, injection, your model bill, directory tokens, the audit
trail, sessions, secrets and dependencies. Three got through. Those three are
closed, and each one has a test that fails if someone ever undoes it.
