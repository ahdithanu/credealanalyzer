import React, { useEffect, useMemo, useState } from 'react';
import { List, Calculator, Table, Split, TrendingUp, Map, FileText, FileSearch, Plus, Download, AlertTriangle, Landmark, CalendarClock } from 'lucide-react';

import './ui/theme.css';
import { calculateMetrics } from './lib/finance';
import { loadDeals, saveDeals, storageStatus } from './lib/storage';
import { dealStore } from './lib/dealStore';
import { isMultiTenant } from './lib/api';
import { useSession } from './lib/useSession';
import SignIn from './screens/SignIn';
import { promoteState } from './lib/waterfall';
import { SAMPLE_DEALS } from './lib/sampleDeals';
import { firmDefault } from './lib/firmDefaults';
import { propertyTypes } from './lib/propertyTypes';
import { exportDealsCSV } from './lib/exportCsv';
import { parseDealFile, importDeal, SEVERITY as FILE_SEVERITY } from './lib/dealFile';
import { readTextFile } from './lib/fileIo';

import Pipeline from './screens/Pipeline';
import DealModel from './screens/DealModel';
import CashFlow from './screens/CashFlow';
import Waterfall from './screens/Waterfall';
import Sensitivity from './screens/Sensitivity';
import MarketIntelligence from './screens/MarketIntelligence';
import ICMemo from './screens/ICMemo';
import DebtOptions from './screens/DebtOptions';
import DocumentReview from './screens/DocumentReview';
import LiveDocumentReview from './screens/LiveDocumentReview';
import LoanWatchlist from './screens/LoanWatchlist';
import { loadWatchlist, saveWatchlist } from './lib/watchlistStore';

/**
 * The rail, in four groups.
 *
 * `group` is not decoration: the rail is nine icons with no text, and nine
 * undifferentiated icons is a list to be memorised rather than a structure to
 * be read. The groups are the four things this product is used for — triage
 * the portfolio, underwrite one deal, research the market and its comparables,
 * and follow maturing loans that are not deals at all — and a hairline between
 * them is the cheapest possible way to say so in 56px.
 */
const VIEWS = [
  { key: 'pipeline', label: 'Pipeline',     Icon: List,        group: 'portfolio' },
  { key: 'model',    label: 'Deal Model',   Icon: Calculator,  group: 'underwrite' },
  { key: 'cashflow', label: 'Cash Flow',    Icon: Table,       group: 'underwrite' },
  { key: 'waterfall', label: 'Waterfall',   Icon: Split,       group: 'underwrite' },
  // Shopping debt is a different task from underwriting one deal: several
  // quotes against one asset, with no winner column.
  { key: 'debt',     label: 'Debt Options', Icon: Landmark,    group: 'underwrite' },
  { key: 'sensitivity', label: 'Sensitivity', Icon: TrendingUp, group: 'underwrite' },
  { key: 'market',   label: 'Market Intel', Icon: Map,         group: 'research' },
  { key: 'memo',     label: 'IC Memo',      Icon: FileText,    group: 'research' },
  // Research, not underwriting. Last in the rail and reachable with no deal
  // selected, because an off-market lead has no deal to select.
  { key: 'watchlist', label: 'Loan Watchlist', Icon: CalendarClock, group: 'watch' },
];

/**
 * What to call the screen you are on.
 *
 * The rail carries no labels, and the title bar used to carry the DEAL name on
 * every screen but the pipeline — so the deal was named twice (once as a
 * heading, once in the selector beside it) and the screen was named nowhere.
 * Cash Flow, Waterfall and Sensitivity had no text anywhere on them saying
 * which screen they were.
 */
const VIEW_LABEL = Object.fromEntries(VIEWS.map((v) => [v.key, v.label]));

/**
 * What each rail group is called once there is room to write it down.
 *
 * Only the groups that hold more than one screen get a caption. "Watchlist"
 * over a lone "Loan Watchlist", or "Portfolio" over a lone "Pipeline", is a
 * heading that says what the item below it already says — the separator does
 * the grouping on its own there.
 */
const GROUP_LABEL = {
  underwrite: 'Underwriting',
  research: 'Research',
};

/** Role decides the landing screen: analysts model, VPs triage. */
const ROLES = {
  analyst: { label: 'Rivera · Analyst', landing: 'model' },
  ic:      { label: 'Rivera · VP Investments', landing: 'pipeline' },
};

const withMetrics = (deals) =>
  (deals || []).map((d) => ({ ...d, metrics: calculateMetrics(d) }));

/**
 * A new, empty deal.
 *
 * Exported so the screen suite can render every screen against the exact object
 * the New deal button produces, rather than against a hand-written approximation
 * that drifts from it.
 */
export function blankDeal() {
  const propertyType = 'multifamily';
  const pick = (f) => firmDefault(f, propertyType);
  return {
    id: Date.now(),
    name: 'Untitled deal',
    stage: 'Screening',
    owner: 'Rivera',
    program: '—',
    propertyType,
    constructionType: 'groundUp',
    location: 'Dallas, TX',
    purchasePrice: 0,
    constructionCost: 0,
    buildingSize: 0,
    units: 0,
    grossRevenue: 0,
    vacancyRate: pick('vacancyRate'),
    operatingExpenseRatio: pick('operatingExpenseRatio'),
    downPayment: pick('downPayment'),
    interestRate: pick('interestRate'),
    loanTerm: pick('loanTerm'),
    exitCapRate: pick('exitCapRate'),
    holdPeriod: 5,
    // Stated, not omitted: a new deal has no promote structure, and every
    // surface reads that null as "these returns are before promote".
    waterfall: null,
  };
}

/**
 * `documentReview`, when given, is { document, predictions, otherSources?,
 * onApply? } for one real uploaded document (contracts C1 and C2): the
 * prop-driven entry point tests use. In the running app the screen is reached
 * from a deal's Documents panel, which opens LiveDocumentReview against the
 * server. No sample document is ever substituted. See docs/document-review.md.
 */
export default function App({ documentReview = null } = {}) {
  const [deals, setDeals] = useState([]);
  const [hydrated, setHydrated] = useState(false);
  // Load and write failures are separate facts. Folding them into one `error`
  // meant a quota failure on save could never be cleared once the user deleted
  // deals to make room, and a corrupt-payload notice (about the load) was
  // overwritten by the next save's verdict.
  const [storageState, setStorageState] = useState({ available: true, loadError: null, writeError: null });
  const [role, setRole] = useState('ic');
  const [view, setView] = useState('pipeline');
  const [selectedId, setSelectedId] = useState(null);
  const [posture, setPosture] = useState('form');
  // The uploaded document open for review, as { dealId, docId }, or null.
  const [reviewTarget, setReviewTarget] = useState(null);
  // What the last deal-file import did, as lines the notice band renders. Kept
  // apart from storageState: a bad file is not a storage failure, and a notice
  // that confuses the two sends somebody to check the wrong thing.
  const [importNotices, setImportNotices] = useState([]);
  // The loan maturity watchlist, held and persisted entirely apart from deals.
  // It is research: no entry here grades, scores or changes a deal.
  const [watchlist, setWatchlist] = useState([]);
  const [watchlistNotice, setWatchlistNotice] = useState(null);
  const [watchlistHydrated, setWatchlistHydrated] = useState(false);
  const session = useSession();

  // ── Hydration ────────────────────────────────────────────────────────────
  //
  // Single-user mode is unchanged from before there was a server: read
  // localStorage, seed the samples when nothing was ever saved. Multi-tenant
  // mode waits for a session first and then reads that firm's deals.
  //
  // The sample portfolio is seeded ONLY in single-user mode. Dropping nine
  // fictional deals into a client firm's audited pipeline would be a support
  // call at best, and at worst a memo citing a deal that does not exist.
  useEffect(() => {
    if (isMultiTenant()) return;
    const { deals: saved, error } = loadDeals();
    setStorageState({ available: storageStatus() === 'available', loadError: error, writeError: null });
    const initial = withMetrics(saved === null ? SAMPLE_DEALS : saved);
    setDeals(initial);
    setSelectedId(initial[0]?.id ?? null);
    setHydrated(true);
  }, []);

  useEffect(() => {
    if (!isMultiTenant() || session.status !== 'authenticated') return;
    let cancelled = false;
    (async () => {
      const { deals: rows, error } = await dealStore.list();
      if (cancelled) return;
      if (error === 'unauthenticated') { session.refresh(); return; }
      setStorageState({
        available: error !== 'unreachable',
        loadError: error === 'unreachable' ? 'unreachable' : null,
        writeError: null,
      });
      const initial = withMetrics(rows || []);
      setDeals(initial);
      setSelectedId(initial[0]?.id ?? null);
      setHydrated(true);
    })();
    return () => { cancelled = true; };
    // Keyed on the TENANT, not just the status: switching firms must reload the
    // pipeline rather than leave the previous firm's deals on screen.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session.status, session.tenant?.id]);

  // ── The watchlist ────────────────────────────────────────────────────────
  //
  // Loaded and written on its own key, in both single-user and multi-tenant
  // mode, because it is browser-local research either way. It deliberately does
  // NOT wait on `hydrated` (the deals flag) and does not seed anything: an
  // empty watchlist is an empty watchlist, and a sample lead is
  // indistinguishable from a real one once it is in the list.
  useEffect(() => {
    const { properties, error } = loadWatchlist();
    setWatchlist(properties);
    setWatchlistNotice(watchlistMessage(error));
    setWatchlistHydrated(true);
  }, []);

  useEffect(() => {
    if (!watchlistHydrated) return;
    const { ok, error } = saveWatchlist(watchlist);
    setWatchlistNotice(ok ? null : watchlistMessage(error));
  }, [watchlist, watchlistHydrated]);

  // Local mode writes the whole collection on every change, because that is
  // what localStorage is: one key holding one document. Remote mode does NOT —
  // it would overwrite a colleague's concurrent edit to a different deal with
  // whatever this tab last read, and turn one changed field into N requests.
  // There, writes happen per deal in the mutators below.
  useEffect(() => {
    if (isMultiTenant() || !hydrated) return;
    const { ok, error } = saveDeals(deals);
    // Cleared on a successful write. A user who met a full quota and then
    // deleted deals to make room must stop being told their work is not saved.
    setStorageState((s) => ({ ...s, writeError: ok ? null : error }));
  }, [deals, hydrated]);

  /**
   * Read a deal file the user picked, and add it WITHOUT replacing anything.
   *
   * Every outcome is reported: a file that is not a deal file, a file from a
   * newer build, types that had to be coerced, and an id that collided with a
   * deal already in the pipeline. The import is additive by construction — see
   * importDeal() — so the worst case here is an extra row, never lost work.
   */
  const importDealFile = async (file) => {
    setImportNotices([]);
    let text;
    try {
      text = await readTextFile(file);
    } catch (err) {
      setImportNotices([`${file?.name || 'That file'} could not be read: ${err.message}`]);
      return;
    }

    const { deal, issues } = parseDealFile(text);
    if (!deal) {
      setImportNotices(issues.map((i) => i.reason));
      return;
    }

    const lines = issues
      .filter((i) => i.severity === FILE_SEVERITY.WARNING)
      .map((i) => i.reason);

    // Computed against `deals` in scope, NOT inside a setDeals updater. React
    // defers the updater, so a collision line pushed from inside it landed
    // after setImportNotices had already read the array — the import happened
    // and the notice said only "Imported <name>", with the collision silent.
    const out = importDeal(deals, deal);
    if (out.renamed) {
      lines.unshift(
        `A deal with id ${deal.id} is already in the pipeline`
        + `${out.collidedWith?.name ? ` (${out.collidedWith.name})` : ''}, `
        + `so this one was added as "${out.imported.name}". Nothing was replaced.`,
      );
    }
    setDeals(withMetrics(out.deals));
    setSelectedId(out.imported.id);
    setImportNotices(lines.length ? lines : [`Imported ${deal.name ?? 'the deal'}.`]);
    setView('model');
  };

  const selected = useMemo(
    () => deals.find((d) => d.id === selectedId) ?? deals[0] ?? null,
    [deals, selectedId],
  );

  const updateDeal = (next) => {
    const withFresh = { ...next, metrics: calculateMetrics(next) };
    setDeals((cur) => cur.map((d) => (d.id === next.id ? withFresh : d)));
    if (!isMultiTenant()) return;
    // Optimistic: the edit is on screen already. A failed write reports itself
    // through the same notice a failed local write does, rather than silently
    // reverting the field under the analyst's cursor mid-keystroke.
    dealStore.update(withFresh)
      .then(() => setStorageState((st) => ({ ...st, writeError: null })))
      .catch(() => setStorageState((st) => ({ ...st, writeError: 'write-failed' })));
  };

  const openDeal = (deal) => {
    setSelectedId(deal.id);
    setView('model');
  };

  const newDeal = () => {
    const d = blankDeal();
    setDeals((cur) => [...cur, { ...d, metrics: calculateMetrics(d) }]);
    setSelectedId(d.id);
    setView('model');
    if (!isMultiTenant()) return;
    // The SERVER assigns the id. The local one is a placeholder that exists
    // only so the row can render before the round trip returns; keeping it
    // would mean every later update posted to an id the server never issued.
    dealStore.create(d)
      .then((saved) => {
        setDeals((cur) => cur.map((x) => (x.id === d.id
          ? { ...x, id: saved.id, updatedAt: saved.updatedAt }
          : x)));
        setSelectedId((cur) => (cur === d.id ? saved.id : cur));
        setStorageState((st) => ({ ...st, writeError: null }));
      })
      .catch(() => setStorageState((st) => ({ ...st, writeError: 'write-failed' })));
  };

  const switchRole = (next) => {
    setRole(next);
    setView(ROLES[next].landing);
  };

  // Derived from the deals in hand, every render — not captured once at mount.
  // Held in state, the list kept naming a deal the analyst had already fixed on
  // the Waterfall screen (and one they had deleted) as unpromoted, while the
  // screen, the memo and the CSV all showed an applied split. A banner and a
  // page stating opposite facts about the same deal is the exact misreading
  // this notice exists to prevent. It is also the SAME predicate those three
  // surfaces run, so it cannot disagree with them by construction.
  const rejectedWaterfalls = useMemo(
    () => deals
      .map((d) => ({ deal: d, promote: promoteState(d.metrics?.model, d.waterfall) }))
      .filter(({ promote }) => promote.state === 'rejected')
      .map(({ deal, promote }) => ({ id: deal.id, name: deal.name ?? null, reason: promote.reason })),
    [deals],
  );

  // Deals whose stored terms could not be read back. NOT the same as a deal
  // nobody has filled in: the data exists and is unreadable, which is a key
  // failure or a destroyed key, and the firm needs to be told rather than shown
  // a screen of blanks with no explanation.
  const unreadableDeals = useMemo(
    () => deals.filter((d) => d.payloadError).map((d) => ({
      id: d.id, name: d.name ?? null, reason: d.payloadError,
    })),
    [deals],
  );

  const notices = statusNotices({ ...storageState, rejectedWaterfalls, unreadableDeals });
  const showDocuments = view === 'documents' && Boolean(documentReview || reviewTarget);
  // Whether the title bar shows the deal selector, which decides where the
  // deal's NAME is printed — see the context line below.
  const dealSwitcher = deals.length > 1 && view !== 'pipeline' && view !== 'watchlist' && !showDocuments;
  // The watchlist is exempt from both deal gates: an off-market lead does not
  // require a deal entry, so the screen must open with an empty pipeline.
  const needsDeal = view !== 'pipeline' && view !== 'watchlist' && !showDocuments && !selected;

  // ── The gate ─────────────────────────────────────────────────────────────
  //
  // Only in multi-tenant mode. In single-user mode there is nothing to sign
  // into and no isolation to enforce, so a login screen there would be the
  // theatre this whole build exists to replace.
  //
  // `loading` renders NOTHING rather than the sign-in screen. The answer needs
  // a round trip, and showing the login page while /auth/me is in flight
  // flashes a sign-in prompt at someone already signed in on every page load.
  if (isMultiTenant() && session.status === 'loading') {
    return <div className="app-booting" aria-busy="true" />;
  }
  if (isMultiTenant() && session.status !== 'authenticated') {
    return <SignIn status={session.status} />;
  }

  return (
    <div className="app">
      {/* The rail carries TEXT. It was nine unlabelled icons with a `title`
          tooltip, which is a thing you learn once and then recall — fine for
          someone in here every day, useless for the analyst who opens
          Waterfall twice a quarter, and absent entirely for anyone not using a
          mouse. The product's own brief puts "icon-only actions without
          labels" on its avoid list.

          The labels cost 116px of content width, so they are spent only where
          there is width to spend: below 1025px the rail collapses back to the
          56px icon column it was, with the group captions falling back to the
          hairlines. Same markup, same destinations, same order, both ways. */}
      <nav className="rail" aria-label="Screens">
        <div className="rail-mark">
          <span className="rail-badge">CRE</span>
          <span className="rail-name">Deal Analyzer</span>
        </div>
        {VIEWS.map(({ key, label, Icon, group }, i) => (
          <React.Fragment key={key}>
            {(i === 0 || group !== VIEWS[i - 1].group) && (
              <>
                <span className="rail-div" />
                {GROUP_LABEL[group] && <span className="rail-cap">{GROUP_LABEL[group]}</span>}
              </>
            )}
            <button
              className={`rail-btn ${view === key ? 'on' : ''}`}
              // `title` stays for the collapsed rail, where the label is
              // hidden and the tooltip is the only thing a hover gives you.
              title={label}
              aria-label={label}
              aria-current={view === key ? 'page' : undefined}
              onClick={() => setView(key)}
            >
              <Icon size={16} />
              {/* aria-hidden: the button already has its accessible name from
                  aria-label, and this would otherwise be announced twice. */}
              <span className="rail-txt" aria-hidden="true">{label}</span>
            </button>
          </React.Fragment>
        ))}
        {(documentReview || reviewTarget) && (
          <button
            className={`rail-btn ${view === 'documents' ? 'on' : ''}`}
            title="Document review"
            aria-label="Document review"
            aria-current={view === 'documents' ? 'page' : undefined}
            onClick={() => setView('documents')}
          >
            <FileSearch size={16} />
            <span className="rail-txt" aria-hidden="true">Document review</span>
          </button>
        )}
        {/* The unlabelled ＋ that used to sit at the foot of the rail is gone.
            It created a deal — the one item in this landmark that was not a
            screen — and it duplicated the labelled "New deal" button in the
            title bar, which is present at every width including a phone. The
            action is unchanged; it now has exactly one control, and it says
            what it does. */}
      </nav>

      <div className="main">
        <header className="topbar">
          {/* The heading names the SCREEN. It used to name the deal, which the
              selector two controls along already did, so the deal was stated
              twice and the screen not at all — on a rail with no labels, Cash
              Flow, Waterfall, Sensitivity and Debt Options carried no text
              anywhere identifying themselves. The deal is the context line
              under it, which is where context belongs. */}
          <h1>{showDocuments ? 'Document review' : VIEW_LABEL[view] ?? 'Deal Model'}</h1>
          {view !== 'pipeline' && view !== 'watchlist' && selected && (
            <span className="sub">
              {/* The deal is named ONCE. With more than one deal in the
                  pipeline the selector on the right carries the name and can
                  be read as well as used; with one deal there is no selector,
                  so the name belongs here. Printing it in both places is how
                  the old header said "Houston Express Tunnel" twice, 1,100px
                  apart, on every screen but the pipeline. */}
              {dealSwitcher ? '' : `${selected.name} · `}
              {selected.location} · {propertyTypes[selected.propertyType]?.name} · {selected.program}
            </span>
          )}
          {view !== 'pipeline' && view !== 'watchlist' && selected && (
            <span className="chip">{selected.stage}</span>
          )}
          <span className="spacer" />
          {session.status === 'authenticated' && (
            // Which firm's data is on screen, stated at all times. On a shared
            // machine, or for a consultant with access to two clients, "whose
            // pipeline am I looking at" must never be a guess.
            //
            // Sign out is no longer INSIDE that chip. A chip is a label; a
            // label containing an underlined button that ends the session is
            // two different things in one 22px box, and the button inherited
            // the chip's 10.5px rather than any control size (rules 9, 10).
            <>
              <span className="chip" title={`Signed in as ${session.user?.email}`}>
                {session.tenant?.name}
              </span>
              <button type="button" className="btn ghost sm" onClick={session.signOut}>
                Sign out
              </button>
            </>
          )}
          {dealSwitcher && (
            <select
              className="inp"
              // Both selects were unnamed: a screen reader announced two
              // combo boxes and nothing about what either chose.
              aria-label="Deal"
              value={selected?.id ?? ''}
              onChange={(e) => setSelectedId(Number(e.target.value))}
            >
              {deals.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
            </select>
          )}
          <select
            className="inp"
            aria-label="Role"
            value={role}
            onChange={(e) => switchRole(e.target.value)}
          >
            {Object.entries(ROLES).map(([k, r]) => <option key={k} value={k}>{r.label}</option>)}
          </select>
          <button className="btn" onClick={() => exportDealsCSV(deals)}>
            <Download size={13} /> Export
          </button>
          <button className="btn primary" onClick={newDeal}>
            <Plus size={13} /> New deal
          </button>
        </header>

        {notices.map((text) => (
          <div className="notice" key={text}><AlertTriangle size={14} /><span>{text}</span></div>
        ))}
        {importNotices.map((text) => (
          <div className="notice" key={text}>
            <AlertTriangle size={14} />
            <span>{text}</span>
            <span className="spacer" />
            <button className="btn ghost" onClick={() => setImportNotices([])}>Dismiss</button>
          </div>
        ))}

        <main className={`content${view === "memo" ? " flush" : ""}`}>
          {showDocuments ? (
            documentReview ? <DocumentReview {...documentReview} /> : (
              <LiveDocumentReview
                dealId={reviewTarget.dealId}
                docId={reviewTarget.docId}
                deal={deals.find((d) => d.id === reviewTarget.dealId) || null}
                onApplyDeal={updateDeal}
              />
            )
          ) : view === 'pipeline' ? (
            // BEFORE the empty-deal check, deliberately. The empty state used to
            // replace this screen entirely, which hid the Import deal control at
            // exactly the moment somebody has no deals and a file in their hand.
            <Pipeline
              deals={deals}
              onOpen={openDeal}
              onExport={() => exportDealsCSV(deals)}
              onImportDeal={importDealFile}
            />
          ) : view === 'watchlist' ? (
            // Before the empty-deal check for the same reason: the watchlist is
            // research about properties you do NOT have a deal on, so an empty
            // pipeline is exactly when it is most worth opening.
            <LoanWatchlist
              properties={watchlist}
              onChange={setWatchlist}
              deals={deals}
              notice={watchlistNotice}
            />
          ) : !deals.length ? (
            <div className="empty">
              No deals yet. Create one to begin underwriting.
            </div>
          ) : needsDeal ? (
            <div className="empty">Select a deal from the pipeline.</div>
          ) : view === 'model' ? (
            <DealModel
              deal={selected}
              onChange={updateDeal}
              posture={posture}
              onPosture={setPosture}
              onOpenReview={(doc) => { setReviewTarget({ dealId: selected.id, docId: doc.id }); setView('documents'); }}
            />
          ) : view === 'cashflow' ? (
            <CashFlow deal={selected} />
          ) : view === 'waterfall' ? (
            <Waterfall deal={selected} onChange={updateDeal} />
          ) : view === 'debt' ? (
            <DebtOptions deal={selected} onChange={updateDeal} />
          ) : view === 'sensitivity' ? (
            <Sensitivity deal={selected} />
          ) : view === 'market' ? (
            <MarketIntelligence deal={selected} />
          ) : (
            <ICMemo deal={selected} />
          )}
        </main>
      </div>
    </div>
  );
}

/**
 * The banner text for whatever state persistence is in.
 *
 * Exported for the suite: the quota branch below was unreachable for the whole
 * life of this file — storage.js's availability probe wrote a key, so a full
 * quota failed the probe and every caller was told the facility was missing —
 * and a notice nobody can reach is not a notice.
 */
/**
 * What to tell a researcher when the watchlist cannot be stored.
 *
 * Separate from `statusNotices` so a watchlist problem never appears as a deal
 * problem, or the reverse: the two stores fail independently and a notice that
 * names the wrong one sends somebody to delete the wrong thing.
 */
export function watchlistMessage(error) {
  if (!error) return null;
  if (error === 'corrupt') {
    return 'The saved watchlist could not be read. The unreadable copy has been kept under a separate key; the list starts empty.';
  }
  if (error === 'quota') {
    return 'Browser storage is full, so watchlist changes are not being saved. Export to CSV, then remove some rows.';
  }
  if (error === 'unavailable') {
    return 'Browser storage is unavailable, so the watchlist will not persist when you close this tab. Export to CSV to keep your work.';
  }
  return 'The watchlist could not be saved to this browser. Export to CSV to keep your work.';
}

export function statusNotices({ available, loadError, writeError, rejectedWaterfalls, unreadableDeals }) {
  const out = [];
  if (loadError === 'corrupt') {
    out.push('Saved deals could not be read and have been set aside for recovery. Starting from the sample portfolio.');
  }
  // The write path is the authority on whether saving works — it is where the
  // browser actually refuses — and the load-time probe only stands in before
  // anything has been written. A full quota and an absent API need different
  // things from the reader (delete some deals, versus leave private browsing),
  // so they get different notices; storage.js is what tells them apart.
  const failure = writeError
    ?? (loadError === 'quota' ? 'quota' : null)
    ?? (available ? null : 'unavailable');
  if (failure === 'quota') {
    out.push('Browser storage is full. Recent changes are not being saved — delete deals you no longer need, or export to CSV to avoid losing work.');
  } else if (failure) {
    out.push('Browser storage is unavailable, so deals will not persist when you close this tab. Export to CSV to keep your work.');
  }
  // A promote structure the engine refuses splits nothing, and the deals
  // carrying one show pre-promote returns everywhere. Silence here would leave
  // an analyst reading project-level numbers on a deal they believe is
  // promoted, which is the one misreading this whole path exists to prevent.
  const rejected = rejectedWaterfalls ?? [];
  if (rejected.length) {
    const named = rejected.map((r) => `${r.name ?? 'a saved deal'} (${r.reason})`).join('; ');
    out.push(
      `${rejected.length === 1 ? 'A saved promote structure has' : `${rejected.length} saved promote structures have`}` +
      ` arithmetic the waterfall cannot run, so no split is applied on ${rejected.length === 1 ? 'that deal' : 'those deals'}` +
      ` and its returns are shown before promote: ${named}. Open the Waterfall screen to correct the structure.`
    );
  }

  // A deal whose stored terms could not be decrypted. Deliberately worded to
  // separate it from an empty deal: the figures are not missing, they are
  // unreadable, and the difference is the difference between "nobody has
  // underwritten this yet" and "call someone".
  const unreadable = unreadableDeals ?? [];
  if (unreadable.length) {
    const named = unreadable.map((d) => d.name ?? 'an untitled deal').join('; ');
    const destroyed = unreadable.some((d) => d.reason === 'key_destroyed');
    out.push(
      `The stored terms for ${unreadable.length === 1 ? 'a deal' : `${unreadable.length} deals`}` +
      ` could not be read back, so ${unreadable.length === 1 ? 'it is' : 'they are'} shown blank: ${named}.` +
      ` The figures are not missing, they are unreadable\u2014${destroyed
        ? 'the encryption key for this organization has been destroyed.'
        : 'this is an encryption failure, not an empty deal.'}` +
      ' Contact your administrator before entering anything over the top of it.'
    );
  }

  return out;
}
