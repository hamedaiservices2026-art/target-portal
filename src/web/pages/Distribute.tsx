// Manager distribution screen (spec section 9, mockup v4): rebalance the
// node's locked per-pack totals between its direct team members under the cap.
//
// Cells hold the text as typed; parseCaseInput turns it into cases (invalid
// text, including an empty cell, is never treated as 0). Live checks run with
// the same checkPack the server uses. Edits are mirrored to sessionStorage
// under draft:{mid}:{nid}:{version} so an expired session (or a reload) does
// not lose them; the mirror is restored when the same version is loaded again.
import { TeamVariance } from './cycle/TargetVariance';
import { useLocation } from 'preact-iso';
import { useCallback, useEffect, useMemo, useState } from 'preact/hooks';
import { categoryBaseline, checkCategories, checkPack, parseCaseInput, type PackCheck } from '../../shared/rules';
import type { PackGroup } from '../../shared/types';
import type { CatTargets, Workspace } from '../../worker/services/distribution';
import { api, ApiError } from '../api';
import { DistributionTable, type Member, type PackInfo, type TableGroup } from '../components/DistributionTable';
import { emptyFilters, parseNumFilter, type FilterLabels, type FilterState } from '../components/Filters';
import { GroupTabs, type GroupTab } from '../components/GroupTabs';
import { statusText } from '../components/StatusBadge';
import { StatusPill } from '../components/StatusPill';
import { fmtDeadline, fmtPeriod } from '../format';
import { fmtNum, t, tf, useLang, type TextKey } from '../i18n';
import { BenchControls, BenchTt, ByCategory, CommissionView, DownloadTables, type SplitMethod, SalesmanPanel, ShiftBar, SplitBar, useBench } from './cycle/DistributeExtras';
import { tc } from '../cycle/i18n';
import { TeamModeBar } from './cycle/TeamMode';
import { KaUpliftOnDistribute } from './cycle/Approve';
import { AdminImport } from './cycle/AdminImport';
import { KaSource, KaTtView } from './cycle/KaSource';
import { useSession } from '../session';

const GROUPS: PackGroup[] = ['CSD', 'Water', 'LRB-Others'];

type Raw = Record<string, string[]>;
type Mirror = Record<string, Record<string, string>>;

// ---------- sessionStorage mirror ----------

const mirrorPrefix = (mid: string, nid: string) => `draft:${mid}:${nid}:`;
const mirrorKey = (mid: string, nid: string, version: number) => `${mirrorPrefix(mid, nid)}${version}`;

function readMirror(key: string): Mirror | null {
  try {
    const s = sessionStorage.getItem(key);
    if (!s) return null;
    const m = JSON.parse(s) as unknown;
    return m && typeof m === 'object' && !Array.isArray(m) ? (m as Mirror) : null;
  } catch {
    return null;
  }
}

function writeMirror(key: string, m: Mirror): void {
  try {
    sessionStorage.setItem(key, JSON.stringify(m));
  } catch { /* storage full or blocked: the edits just are not mirrored */ }
}

/** Removes this node's mirrors, except `keep`. */
function clearMirrors(mid: string, nid: string, keep?: string): void {
  try {
    const prefix = mirrorPrefix(mid, nid);
    const doomed: string[] = [];
    for (let i = 0; i < sessionStorage.length; i++) {
      const k = sessionStorage.key(i);
      if (k && k.startsWith(prefix) && k !== keep) doomed.push(k);
    }
    doomed.forEach((k) => sessionStorage.removeItem(k));
  } catch { /* storage unavailable */ }
}

// ---------- formatting ----------

function rawFromServer(w: Workspace): Raw {
  return Object.fromEntries(w.packs.map((p) => [p.code, w.children.map((c) => fmtNum(c.values[p.code] ?? 0))]));
}

// ---------- page ----------

export function Distribute({ mid = '', nid = '' }: { mid?: string; nid?: string }) {
  const { route } = useLocation();
  const [lang] = useLang();
  const me = useSession().user;
  const [ws, setWs] = useState<Workspace | null>(null);
  const bench = useBench(ws, mid, nid);
  const [loadErr, setLoadErr] = useState<TextKey | null>(null);
  const [raw, setRaw] = useState<Raw>({});
  const [commOpen, setCommOpen] = useState(false);
  // The category totals typed per person on the category table (kept while the packs change).
  const [cats, setCatsState] = useState<CatTargets>({});
  // Distribute: by category first, then by pack (the category table), or directly by pack (no category table).
  const [byCat, setByCat] = useState(false);
  // The Sales Contribution % method: (Avg + PAGO) ÷ 2, or the average sales only (remembered on this browser).
  const [method, setMethodState] = useState<SplitMethod>(() => { try { return (['avg', 'sum'] as const).find((x) => x === localStorage.getItem('split-method')) ?? 'mix'; } catch { return 'mix'; } });
  const setMethod = (m: SplitMethod) => { setMethodState(m); try { localStorage.setItem('split-method', m); } catch { /* ignore */ } };
  // The split of the last "Save and split by pack" (per person, per pack): shifts after it are measured from it.
  const [split, setSplitState] = useState<Record<string, Record<string, number>> | null>(null);
  const [version, setVersion] = useState(0);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState<'save' | 'submit' | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [notice, setNotice] = useState<TextKey | null>(null);
  const [restored, setRestored] = useState(false);
  const [stale, setStale] = useState(false);
  const [failed, setFailed] = useState<Record<string, PackCheck> | null>(null);
  const [error, setError] = useState<TextKey | null>(null);
  const [noRoutesNode, setNoRoutesNode] = useState<string | null>(null);

  const [tab, setTab] = useState<GroupTab>('all');
  const [q, setQ] = useState('');
  const [hideZero, setHideZero] = useState(true);
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [filters, setFilters] = useState<FilterState>(() => emptyFilters(0));

  const load = useCallback(async (): Promise<boolean> => {
    try {
      const w = await api<Workspace>('GET', `/api/months/${mid}/nodes/${nid}`);
      const server = rawFromServer(w);
      let r = server;
      let back = false;
      const key = mirrorKey(mid, nid, w.version);
      clearMirrors(mid, nid, w.editable ? key : undefined);
      const m = w.editable ? readMirror(key) : null;
      if (m) {
        r = Object.fromEntries(Object.entries(server).map(([p, arr]) => [p, arr.map((v, i) => {
          const saved = m[w.children[i]!.key]?.[p];
          if (typeof saved !== 'string') return v;
          const n = parseCaseInput(saved);
          return n === null ? saved : fmtNum(n);
        })]));
        back = Object.keys(r).some((p) => r[p]!.some((v, i) => parseCaseInput(v) !== parseCaseInput(server[p]![i]!)));
        if (!back) clearMirrors(mid, nid);
      }
      setWs(w);
      setVersion(w.version);
      setRaw(r);
      setCatsState(w.cats ?? {});
      setSplitState(w.split ?? null);
      setDirty(back);
      setRestored(back);
      setStale(false);
      setFailed(null);
      setError(null);
      setLoadErr(null);
      setConfirming(false);
      setFilters((f) => (f.members.length === w.children.length ? f : emptyFilters(w.children.length)));
      return true;
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) return false; // the app goes to /login
      // Not this person's team (a link or a page left open by someone else): their own Home instead.
      if (e instanceof ApiError && (e.status === 403 || e.status === 404)) { route('/', true); return false; }
      setLoadErr('dsLoadError');
      return false;
    }
  }, [mid, nid]);

  useEffect(() => {
    setWs(null);
    void load();
  }, [load]);

  // ---- derived, per workspace ----
  const codes = useMemo(() => (ws ? ws.packs.map((p) => p.code) : []), [ws]);
  const packIdx = useMemo(() => Object.fromEntries(codes.map((c, i) => [c, i])), [codes]);
  const totals = useMemo<Record<string, number>>(() => (ws ? { ...ws.totals } : {}), [ws]);
  const starts = useMemo<Record<string, number[]>>(
    () => (ws ? Object.fromEntries(codes.map((p) => [p, ws.children.map((c) => c.starts[p] ?? 0)])) : {}),
    [ws, codes],
  );
  const ordered = useMemo(() => {
    const byGroup = new Map<PackGroup, string[]>(GROUPS.map((g) => [g, []]));
    if (ws) {
      const sorted = [...ws.packs].sort((a, b) => a.sort - b.sort || (a.code < b.code ? -1 : a.code > b.code ? 1 : 0));
      for (const p of sorted) (byGroup.get(p.grp as PackGroup) ?? byGroup.get('LRB-Others')!).push(p.code);
    }
    return byGroup;
  }, [ws]);
  const members = useMemo<Member[]>(() => (ws ? ws.children.map((c) => {
    const leaf = c.key.startsWith('l:');
    const title = leaf ? `${ws.node.workspace === 'ka' ? 'KAE' : t('dsRoute')} ${c.label}` : c.label;
    // Key Account: a KAE ID with the KAE name (no salesman ID).
    const sub = leaf ? (c.sub ? (ws.node.workspace === 'ka' ? c.sub : `${t('dsSalesman')} ${c.sub}`) : '') : c.sub;
    return { key: c.key, title, sub, aria: sub ? `${title} · ${sub}` : title };
  }) : []), [ws, lang]);

  // Visible member columns: a search that matches a member (route, salesman,
  // node or manager name) shows only those columns. Memoized so pack rows keep
  // the same `vis` array while typing in a cell.
  const [vis, memberHit] = useMemo((): [number[], boolean] => {
    const needle = q.trim().toLowerCase();
    const hits = needle ? members.map((m, i) => (`${m.title} ${m.sub}`.toLowerCase().includes(needle) ? i : -1)).filter((i) => i >= 0) : [];
    return hits.length ? [hits, true] : [members.map((_m, i) => i), false];
  }, [members, q]);

  const ruleOpts = useMemo(() => (ws ? {
    rule2: ws.rules.rule2, rule3: ws.rules.rule3, personCapPct: ws.rules.personCapPct.map((x) => x ?? undefined), personBase: ws.rules.base,
    minCases: ws.rules.minCases ?? 0, freeTotal: !!ws.rules.freeTotal,
  } : {}), [ws]);

  // Each person's start resized to their category totals (the ones typed on the category table, else the
  // packs now): a category total set on purpose is not counted as cases moved; a shift of a pack between
  // people is (the server checks the same on submit).
  const base = useMemo<Record<string, number[]>>(() => {
    if (!ws) return {};
    const grp = new Map(ws.packs.map((p) => [p.code, p.grp]));
    const people = ws.children.map((_c, i) => i);
    const st = people.map((i) => Object.fromEntries(codes.map((p) => [p, starts[p]?.[i] ?? 0])));
    const val = people.map((i) => Object.fromEntries(codes.map((p) => [p, parseCaseInput(raw[p]?.[i] ?? '') ?? 0])));
    const b = split
      ? ws.children.map((c) => split[c.key] ?? {})
      : categoryBaseline(st, val, codes, (p) => grp.get(p) ?? 'LRB-Others', (i, c) => cats[ws.children[i]!.key]?.[c]);
    return Object.fromEntries(codes.map((p) => [p, people.map((i) => b[i]![p] ?? 0)]));
  }, [ws, codes, starts, raw, cats, split]);
  // The threshold on the category table (categories with totals set), as the server checks it on submit.
  const catChecks = useMemo(() => {
    if (!ws) return { ok: true, byCat: {} as Record<string, PackCheck> };
    const grp = new Map(ws.packs.map((p) => [p.code, p.grp]));
    const people = ws.children.map((_c, i) => i);
    const st = people.map((i) => Object.fromEntries(codes.map((p) => [p, starts[p]?.[i] ?? 0])));
    const val = people.map((i) => Object.fromEntries(codes.map((p) => [p, parseCaseInput(raw[p]?.[i] ?? '') ?? 0])));
    return checkCategories(ws.totals, st, val, codes, (p) => grp.get(p) ?? 'LRB-Others', (i, c) => cats[ws.children[i]!.key]?.[c], ws.capPct, ruleOpts);
  }, [ws, codes, starts, raw, cats, ruleOpts]);
  // Per-pack checks, cached by the identity of the pack's raw array (and the baseline): an edit
  // replaces one pack's array, so only that pack is re-checked unless the baseline moved.
  const cache = useMemo(() => new WeakMap<string[], PackInfo>(), [ws, base]);
  const info = useCallback((pack: string): PackInfo => {
    const r = raw[pack] ?? [];
    let hit = cache.get(r);
    if (!hit) {
      const nums = r.map((v) => parseCaseInput(v) ?? Number.NaN);
      const invalid = nums.map((n) => Number.isNaN(n));
      hit = {
        nums, invalid, anyInvalid: invalid.some(Boolean),
        check: checkPack(totals[pack] ?? 0, base[pack] ?? [], nums, ws?.capPct ?? 0, ruleOpts),
      };
      cache.set(r, hit);
    }
    return hit;
  }, [raw, cache, totals, base, ws, ruleOpts]);

  // Mirror unsaved edits for this version.
  useEffect(() => {
    if (!ws || !ws.editable || !dirty) return;
    const m: Mirror = {};
    ws.children.forEach((c, i) => {
      m[c.key] = Object.fromEntries(codes.map((p) => [p, raw[p]?.[i] ?? '']));
    });
    writeMirror(mirrorKey(mid, nid, version), m);
  }, [raw, dirty, version, ws]);

  // ---- edits ----
  const touched = () => {
    setDirty(true);
    setNotice(null);
    setFailed(null);
  };
  const onCell = useCallback((pack: string, i: number, value: string) => {
    setRaw((prev) => ({ ...prev, [pack]: (prev[pack] ?? []).map((v, j) => (j === i ? value : v)) }));
    touched();
  }, []);
  const onCommit = useCallback((pack: string, i: number) => {
    // Show what was understood: "٣٥٠" or "1,200" becomes 350 / 1200.
    setRaw((prev) => {
      const v = prev[pack]?.[i] ?? '';
      const n = parseCaseInput(v);
      if (n === null || fmtNum(n) === v) return prev;
      return { ...prev, [pack]: prev[pack]!.map((x, j) => (j === i ? fmtNum(n) : x)) };
    });
  }, []);
  // Reset: back to the numbers as last saved (the server's).
  const onReset = useCallback((pack: string) => {
    if (!ws) return;
    setRaw((prev) => ({ ...prev, [pack]: ws.children.map((c) => fmtNum(c.values[pack] ?? 0)) }));
    touched();
  }, [ws]);
  const apply = useCallback((next: Record<string, string[]>) => { setRaw((prev) => ({ ...prev, ...next })); touched(); }, []);
  // A change on the category table: the split by pack has to be made again (until then the packs are
  // measured from the starts resized to the category totals).
  const setCats = useCallback((next: CatTargets) => { setCatsState(next); setSplitState(null); touched(); }, []);
  const onSplit = useCallback((values: Record<string, number[]>) => {
    if (!ws) return;
    setSplitState(Object.fromEntries(ws.children.map((c, i) => [c.key, Object.fromEntries(codes.map((p) => [p, values[p]?.[i] ?? 0]))])));
  }, [ws, codes]);
  const onToggle = useCallback((g: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(g)) next.delete(g);
      else next.add(g);
      return next;
    });
  }, []);

  if (loadErr) {
    return (
      <section class="card">
        <h1>{t('distributeTitle')}</h1>
        <div class="alert" role="alert">{t(loadErr)}</div>
        <p><button type="button" class="btn" onClick={() => void load()}>{t('dsRetry')}</button></p>
      </section>
    );
  }
  if (!ws) {
    return (
      <section class="card">
        <h1>{t('distributeTitle')}</h1>
        <p class="muted">{t('loading')}</p>
      </section>
    );
  }

  // ---- live state over all packs (cached per pack) ----
  let passing = 0;
  let counted = 0;
  let allOk = true;
  let anyInvalid = false;
  for (const p of codes) {
    const inf = info(p);
    if (!inf.check.ok) allOk = false;
    if (inf.anyInvalid) anyInvalid = true;
    if ((totals[p] ?? 0) > 0) {
      counted++;
      if (inf.check.ok) passing++;
    }
  }
  const grandTotal = codes.reduce((a, p) => a + (totals[p] ?? 0), 0);
  // Key Account Head: the team's total may differ from the target received.
  const teamSum = codes.reduce((a, p) => a + info(p).nums.reduce((x, n) => x + (Number.isFinite(n) ? n : 0), 0), 0);
  const leafTeam = ws.children.length > 0 && ws.children.every((c) => c.key.startsWith('l:'));

  // ---- search and filters ----
  const s = q.trim().toLowerCase();
  const fTgt = parseNumFilter(filters.tgt);
  const fMoved = parseNumFilter(filters.moved);
  const fMembers = filters.members.map(parseNumFilter);
  const fPack = filters.pack.trim().toLowerCase();
  const passes = (p: string): boolean => {
    const lower = p.toLowerCase();
    if (s && !memberHit && !lower.includes(s)) return false;
    if (fPack && !lower.includes(fPack)) return false;
    const inf = info(p);
    if (!fTgt(totals[p] ?? 0)) return false;
    for (const i of vis) if (!(fMembers[i] ?? (() => true))(inf.nums[i] ?? Number.NaN)) return false;
    if (!fMoved(inf.check.moved)) return false;
    if (filters.status === 'ok' && !inf.check.ok) return false;
    if (filters.status === 'bad' && inf.check.ok) return false;
    return true;
  };
  // A pack with no target but with sales (avg, PAGO or YAGO) stays listed: its sales are checked too.
  const sold = (p: string) => !!bench.fn && ws.children.some((_c, i) => { const b = bench.fn!(p, i); return !!b && (b.avg !== 0 || b.pago !== 0 || b.yago !== 0); });
  const groups: TableGroup[] = GROUPS.filter((g) => tab === 'all' || g === tab).map((grp) => {
    const all = (ordered.get(grp) ?? []).filter((p) => !(hideZero && (totals[p] ?? 0) === 0 && !sold(p)));
    return { grp, all, shown: all.filter(passes) };
  });

  const filterLabels: FilterLabels = {
    text: t('dsFilterText'), num: t('dsFilterNum'), label: (col) => tf('dsFilterLabel', { col }),
    pack: t('dsColPack'), target: t('dsColTarget'), moved: t('dsColMoved'), status: t('dsColStatus'),
    all: t('dsAll'), ok: t('dsOk'), problems: t('dsProblems'),
  };

  // ---- save / submit ----
  const editable = ws.editable;
  const canSave = editable && !stale && busy === null && !anyInvalid;
  // A supervisor submits only once every route has a salesman ID.
  const noSalesman = ws.node.level === 'head' || ws.node.workspace === 'ka' ? [] : ws.children.filter((c) => c.key.startsWith('l:') && !c.sub?.trim()).map((c) => c.label);
  // The table by pack against the category totals typed: each person and category still off.
  const grpOf = new Map(ws.packs.map((p) => [p.code, p.grp]));
  const catGaps = ws.children.flatMap((c, i) => Object.entries(cats[c.key] ?? {}).flatMap(([g, n]) => {
    const gap = n - codes.filter((p) => (grpOf.get(p) ?? 'LRB-Others') === g).reduce((a, p) => a + (Number.isFinite(info(p).nums[i]) ? info(p).nums[i]! : 0), 0);
    return gap ? [`${c.label} ${g} ${gap > 0 ? '+' : ''}${fmtNum(gap)}`] : [];
  }));
  const canSubmit = canSave && allOk && catChecks.ok && noSalesman.length === 0;
  // Why Submit waits, in words: each pack and category that does not pass, and what it needs.
  const why: string[] = [];
  if (editable && !canSubmit) {
    if (stale) why.push(tc('whyStale'));
    if (anyInvalid) why.push(tc('whyInvalid'));
    const bad = codes.filter((p) => !info(p).check.ok);
    for (const p of bad.slice(0, 12)) {
      const ck = info(p).check;
      why.push(ck.status === 'moved_too_much' ? tc('whyMoved', { p, m: fmtNum(ck.moved), c: fmtNum(ck.cap) })
        : ck.status === 'person_over_cap' ? tc('whyPerson', { p, list: ws.children.map((c, i) => ({ c, d: Math.abs((info(p).nums[i] ?? 0) - (base[p]?.[i] ?? 0)), cap: ck.caps[i] ?? ck.cap })).filter((x) => x.d > x.cap).map((x) => `${x.c.label} ${fmtNum(x.d)} / ${fmtNum(x.cap)}`).join(', ') })
        : `${p}: ${statusText(ck)}`);
    }
    if (bad.length > 12) why.push(tc('whyMore', { n: bad.length - 12 }));
    for (const [c, ck] of Object.entries(catChecks.byCat)) if (!ck.ok) why.push(tc('whyCat', { c, m: fmtNum(ck.moved), cap: fmtNum(ck.cap) }));
    if (noSalesman.length) why.push(tc('whySalesman', { n: noSalesman.length }));
  }

  function handleError(e: unknown) {
    if (e instanceof ApiError) {
      if (e.status === 401) return; // the app goes to /login; the mirror keeps the edits
      if (e.status === 409) return setStale(true);
      if (e.status === 400 && e.body.error === 'rules_failed' && e.body.byPack && typeof e.body.byPack === 'object') {
        return setFailed(e.body.byPack as Record<string, PackCheck>);
      }
      if (e.status === 400 && e.body.error === 'salesman_missing') {
        void load();
        return setError('errGeneric');
      }
      if (e.status === 400 && e.body.error === 'no_routes' && typeof e.body.node === 'string') {
        setNoRoutesNode(e.body.node);
        return setError('errNoRoutes');
      }
      return setError('errGeneric');
    }
    setError('errNetwork');
  }

  /** PUT the draft; returns the new version. */
  async function putDraft(over?: { values: Record<string, number[]>; split: Record<string, Record<string, number>>; cats?: CatTargets }): Promise<number> {
    const values = Object.fromEntries(ws!.children.map((c, i) => [c.key, Object.fromEntries(codes.map((p) => [p, over?.values[p]?.[i] ?? info(p).nums[i]!]))]));
    const res = await api<{ version: number }>('PUT', `/api/months/${mid}/nodes/${nid}/draft`, {
      values, version, cats: (() => { const c = over?.cats ?? cats; return Object.keys(c).length ? c : null; })(), split: over ? over.split : split,
    });
    clearMirrors(mid, nid);
    setDirty(false);
    setRestored(false);
    setVersion(res.version);
    return res.version;
  }

  async function onSave() {
    if (!canSave) return;
    setBusy('save');
    setNotice(null);
    setError(null);
    try {
      await putDraft();
      setNotice('dsSaved');
    } catch (e) {
      handleError(e);
    } finally {
      setBusy(null);
    }
  }

  /** Save and split by pack: the packs split by average sales within the category totals (not counted in
   *  the threshold), saved; the shifts made after it are measured from this split. */
  async function onSaveSplit(next: Record<string, number[]> | null, newCats?: CatTargets) {
    if (!canSave || !ws) return;
    const vals = next ?? Object.fromEntries(codes.map((p) => [p, info(p).nums.map((n) => (Number.isFinite(n) ? n : 0))]));
    const full = Object.fromEntries(codes.map((p) => [p, vals[p] ?? info(p).nums.map((n) => (Number.isFinite(n) ? n : 0))]));
    const sp = Object.fromEntries(ws.children.map((c, i) => [c.key, Object.fromEntries(codes.map((p) => [p, full[p]![i] ?? 0]))]));
    setRaw((prev) => ({ ...prev, ...Object.fromEntries(Object.entries(full).map(([p, v]) => [p, v.map(fmtNum)])) }));
    setSplitState(sp);
    if (newCats) setCatsState(newCats);
    setBusy('save');
    setNotice(null);
    setError(null);
    try {
      await putDraft({ values: full, split: sp, cats: newCats });
      setNotice('dsSaved');
    } catch (e) {
      handleError(e);
    } finally {
      setBusy(null);
    }
  }

  /** Reset: back to the numbers last saved, or to the target as it reached this person. */
  function onResetAll(to: 'saved' | 'start') {
    if (!ws) return;
    if (to === 'saved') {
      setRaw(rawFromServer(ws));
      setCatsState(ws.cats ?? {});
      setSplitState(ws.split ?? null);
    } else {
      setRaw(Object.fromEntries(ws.packs.map((p) => [p.code, ws.children.map((c) => fmtNum(c.starts[p.code] ?? 0))])));
      setCatsState({});
      setSplitState(null);
    }
    touched();
  }

  async function onSubmit() {
    if (!canSubmit) return;
    setConfirming(false);
    setBusy('submit');
    setNotice(null);
    setError(null);
    try {
      // Submit sends the saved draft: save what is on screen first.
      const v = await putDraft();
      await api('POST', `/api/months/${mid}/nodes/${nid}/submit`, { version: v });
      clearMirrors(mid, nid);
      if (await load()) setNotice('dsSubmitted');
    } catch (e) {
      handleError(e);
    } finally {
      setBusy(null);
    }
  }

  function onDiscard() {
    clearMirrors(mid, nid);
    setRaw(rawFromServer(ws!));
    setDirty(false);
    setRestored(false);
  }

  const readOnlyKey: TextKey | null = editable ? null
    : ws.node.status === 'submitted' ? 'dsRoSubmitted' : ws.node.status === 'waiting' ? 'dsRoWaiting' : 'dsRoView';
  const failedPacks = failed ? Object.entries(failed).filter(([, c]) => !c.ok) : [];

  return (
    <BenchTt.Provider value={!!ws.kaTt && bench.on}>
    <section class="distribute">
      <div class="ds-head">
        <div>
          <p class="crumbs muted">
            {fmtPeriod(ws.month.period, lang)} › {ws.node.deptCode} › {ws.node.name}
          </p>
          <h1>{t('distributeTitle')}</h1>
        </div>
        <StatusPill status={ws.node.status} testId="node-status" />
        <a class="btn" href={`/m/${mid}/n/${nid}/branch`}>{t('viewBranch')}</a>
      </div>

      <div class="summary">
        <div class="card">
          <div class="k">{t('dsMyTarget')}<span class="lock">{t('dsLocked')}</span></div>
          <div class="v">{fmtNum(grandTotal)} <small>{t('dsCases')}</small></div>
        </div>
        <div class="card">
          <div class="k">{t('dsTeam')}</div>
          <div class="v">{fmtNum(ws.children.length)} <small>{leafTeam && ws.node.workspace === 'ka' ? 'KAE IDs' : t(leafTeam ? 'dsSalesmen' : 'dsMembers')}</small></div>
        </div>
        <div class="card">
          <div class="k">{t('dsCap')}</div>
          <div class="v">{ws.rules.capOn === false || ws.rules.freeTotal ? <small data-testid="cap-off">{tc('capOffShort')}</small> : <><bdi>{ws.capPct}%</bdi> <small>{t('dsCapSub')}</small></>}</div>
        </div>
        <div class="card">
          <div class="k">{t('dsPassing')}</div>
          <div class="v" data-testid="passing">{fmtNum(passing)} <small>{t('dsOf')} {fmtNum(counted)}</small></div>
        </div>
        <div class="card">
          <div class="k">{t('dsDeadline')}</div>
          <div class="v" data-testid="deadline">{fmtDeadline(ws.month.deadline, lang)}</div>
        </div>
      </div>

      {ws.rules.freeTotal && (
        <div class={`banner ${teamSum === grandTotal ? 'info' : 'warn'}`} data-testid="ka-free-total">
          {tc('kaFreeTotal', { sent: fmtNum(grandTotal), now: fmtNum(teamSum), diff: `${teamSum - grandTotal > 0 ? '+' : ''}${fmtNum(teamSum - grandTotal)}` })}
        </div>
      )}

      <TeamModeBar ws={ws} mid={mid} nid={nid} onChanged={() => void load()} />
      {ws.byHead && <div class="banner info" data-testid="by-head">{tc('teamByHead')}</div>}
      {stale && (
        <div class="banner bad" role="alert" data-testid="stale-banner">
          <b>{t('dsStale')}</b> <span>{t('dsStaleText')}</span>
          <button type="button" class="btn" onClick={() => void load()}>{t('dsReload')}</button>
        </div>
      )}
      {restored && (
        <div class="banner warn" role="status" data-testid="restored-notice">
          <span>{t('dsRestored')}</span>
          <button type="button" class="btn link" onClick={onDiscard}>{t('dsDiscard')}</button>
        </div>
      )}
      {failed && (
        <div class="banner bad" role="alert" data-testid="rules-failed">
          <b>{t('dsRulesFailed')}</b>
          <ul>{failedPacks.map(([p, c]) => <li key={p}><bdi>{p}</bdi>: {statusText(c)}</li>)}</ul>
        </div>
      )}
      {error && <div class="alert" role="alert">{error === 'errNoRoutes' ? tf(error, { node: noRoutesNode ?? '' }) : t(error)}</div>}
      {notice && <div class="banner ok" role="status" data-testid="notice">{t(notice)}</div>}

      {ws.node.workspace !== 'ka' && ws.children.some((c) => c.key.startsWith('l:')) && <SalesmanPanel ws={ws} mid={mid} onChanged={() => void load()} />}
      {/* Every control of the screen in one box, so the tables start high on the page. */}
      <div class="card ds-box" data-testid="ds-box">
        <div class="toolbar">
          <GroupTabs value={tab} onChange={setTab} />
          <div class="search">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
              <circle cx="11" cy="11" r="7" /><path d="m20 20-4-4" />
            </svg>
            <input
              type="search" value={q} placeholder={t('dsSearch')} aria-label={t('dsSearchLabel')}
              onInput={(e) => setQ((e.target as HTMLInputElement).value)}
            />
          </div>
          <label>
            <input type="checkbox" checked={hideZero} onChange={(e) => setHideZero((e.target as HTMLInputElement).checked)} />
            {' '}{t('dsHideZero')}
          </label>
          <button type="button" class="btn link" onClick={() => { setFilters(emptyFilters(ws.children.length)); setQ(''); }}>
            {t('dsClearFilters')}
          </button>
          <span class="spacer" />
          <DownloadTables ws={ws} codes={codes} info={info} totals={totals} bench={bench.fn} cats={cats} />
          {editable && (
            <button type="button" class="btn primary" disabled={!canSubmit} onClick={() => setConfirming(true)}>
              {busy === 'submit' ? t('dsSubmitting') : ws.node.level === 'head' ? tc('approveSendMgrs') : t('dsSubmit')}
            </button>
          )}
        </div>
        <div class="toolbar">
          {ws.children.length > 1 && (
            <>
              <b class="small">{tc('cdDistHow')}</b>
              <div class="seg" role="radiogroup" aria-label={tc('cdDistHow')} data-testid="dist-how">
                <label class={`tab${byCat ? ' on' : ''}`}><input type="radio" name="dist-how" checked={byCat} onChange={() => setByCat(true)} data-testid="dist-cat" />{tc('cdDistCat')}</label>
                <label class={`tab${byCat ? '' : ' on'}`}><input type="radio" name="dist-how" checked={!byCat} data-testid="dist-pack"
                  onChange={() => { setByCat(false); if (Object.keys(cats).length) setCats({}); }} />{tc('cdDistPack')}</label>
              </div>
            </>
          )}
          <BenchControls ws={ws} b={bench} />
          <span class="spacer" />
          <button type="button" class={`btn${commOpen ? ' primary' : ''}`} aria-pressed={commOpen} data-testid="comm-toggle" onClick={() => setCommOpen(!commOpen)}>{tc('commTitle')}</button>
        </div>
        <p class="legend">
          {readOnlyKey && <span class="pill" data-testid="read-only">{t(readOnlyKey)}</span>}
          {!ws.rules.freeTotal && <span><b>{t('dsRule1h')}</b> {t('dsRule1')}</span>}
          {ws.rules.rule2 && <span><b>{t('dsRule2h')}</b> {t('dsRule2')}</span>}
          {ws.rules.rule3 && <span><b>{t('dsRule3h')}</b> {t('dsRule3')}</span>}
        </p>
      </div>
      {why.length > 0 && (
        <div class="banner warn small" role="status" data-testid="submit-why">
          <b>{tc('whyTitle')}</b>
          <ul style={{ margin: '4px 0 0', paddingInlineStart: '18px' }}>{why.map((w) => <li key={w}>{w}</li>)}</ul>
        </div>
      )}
      {editable && noSalesman.length > 0 && (
        <div class="banner warn" role="status" data-testid="salesman-missing">
          {tc('salesmanMissing', { n: noSalesman.length, list: noSalesman.slice(0, 10).join(', ') + (noSalesman.length > 10 ? '…' : '') })}
        </div>
      )}
      {confirming && editable && (
        <div class="banner warn confirm" role="alertdialog" aria-label={t('dsSubmit')}>
          <span>{t('dsConfirm')}</span>
          <button type="button" class="btn primary" disabled={!canSubmit} onClick={() => void onSubmit()}>{t('dsConfirmYes')}</button>
          <button type="button" class="btn" onClick={() => setConfirming(false)}>{t('dsCancel')}</button>
        </div>
      )}

      {byCat && <SplitBar ws={ws} codes={codes} info={info} totals={totals} editable={editable} bench={bench.fn} onApply={apply} cats={cats} onCats={setCats} onSplit={onSplit} method={method} onMethod={setMethod} />}
      {byCat && <ByCategory ws={ws} codes={codes} info={info} totals={totals} editable={editable} bench={bench.fn}
        onApply={apply} onSaveSplit={canSave ? (v, c) => void onSaveSplit(v, c) : undefined} saving={busy !== null} cats={cats} onCats={setCats}
        catCheck={(c) => catChecks.byCat[c]} onReset={onResetAll} method={method} />}
      {byCat && catGaps.length > 0 && <div class="banner warn small" data-testid="cat-gaps">{tc('catGapsBanner', { list: catGaps.join(' · ') })}</div>}
      <CommissionView ws={ws} codes={codes} info={info} totals={totals} open={commOpen} />
      {!byCat && editable && <div class="toolbar">
        <button type="button" class="btn" data-testid="reset-saved" disabled={busy !== null} title={tc('resetSavedHelp')} onClick={() => onResetAll('saved')}>{tc('resetSaved')}</button>
        <button type="button" class="btn danger" data-testid="reset-start" disabled={busy !== null} title={tc('resetStartHelp')} onClick={() => onResetAll('start')}>{tc('resetStart')}</button>
      </div>}
      <SplitBar ws={ws} codes={codes} info={info} totals={totals} editable={editable} bench={bench.fn} onApply={apply} keep={byCat} direct={!byCat} cats={cats} onCats={setCats} onSplit={onSplit}
        onSaveSplit={canSave ? (v, c) => void onSaveSplit(v, c) : undefined} saving={busy !== null} method={method} onMethod={setMethod} />
      <ShiftBar ws={ws} codes={codes.filter((p) => (totals[p] ?? 0) > 0)} info={info} editable={editable} onApply={apply} />
      <KaSource ws={ws} />
      {ws.node.workspace === 'ka' && ws.node.level === 'head' && ws.node.status === 'in_progress' && editable && <KaUpliftOnDistribute nodeId={Number(nid)} onDone={() => void load()} />}
      {ws.node.workspace === 'ka' && !(ws.node.level === 'head' && ws.node.status === 'in_progress' && editable) && <KaTtView ws={ws} />}

      <div class="toolbar ds-table-bar" data-testid="table-bar">
        <h2 class="cy-step-title"><span class="n">{byCat ? 2 : 1}</span> {tc('distByPack')}</h2>
        <button type="button" class="btn link" onClick={() => setCollapsed(new Set())}>{t('dsExpandAll')}</button>
        <button type="button" class="btn link" onClick={() => setCollapsed(new Set(GROUPS))}>{t('dsCollapseAll')}</button>
        <span class="spacer" />
        {editable && (me?.role === 'admin' || !!me?.actingBy) && <AdminImport ws={ws} codes={codes} info={info} onApply={apply} />}
        {editable && (
          <button type="button" class="btn" disabled={!canSave} data-testid="save-draft" onClick={() => void onSave()}>
            {busy === 'save' ? t('dsSaving') : t('dsSave')}
          </button>
        )}
      </div>
      <DistributionTable
        groups={groups} members={members} vis={vis} totals={totals} starts={base} raw={raw} packIdx={packIdx}
        info={info} collapsed={collapsed} onToggle={onToggle} editable={editable} lang={lang}
        filters={filters} onFilters={setFilters} filterLabels={filterLabels}
        onCell={onCell} onCommit={onCommit} onReset={onReset} bench={bench.fn}
      />
      {editable && <p class="foot">{t('dsFoot')}</p>}
      <TeamVariance key={ws.version} monthId={ws.month.id} nodeId={ws.node.id} />
    </section>
    </BenchTt.Provider>
  );
}
