// The monthly target cycle per workspace (handover section 3):
//   Admin prepares -> Commercial Director splits by department (optional step)
//   -> Admin calculates per route and sends to each Head of Department
//   -> Head approves (or returns) -> the existing top-down distribution runs.
//
// Heavy work (the CD's default split from sales, the cascade to routes) runs
// in the browser with src/shared/calc; the Worker re-checks every total before
// it stores anything, and computes the CD final fit itself (it is small:
// packs x departments per category).
import { cdFinal, cdFollowDept, cdReconcile, cdSubmitProblems, type CdWork, type PackCat } from '../../shared/calc/cd';
import { packKey } from '../../shared/calc/packs';
import type { SessionUser, Workspace } from '../auth';
import { all, one } from '../db';
import type { Env } from '../index';
import { auditStatement } from './audit';
import { month as parseMonth, readMonthData, readOrg } from './cycleData';
import { ttAddByRoute, type KamTtMonth } from '../../shared/calc/kaTt';
import { ApiError, bad, forbidden, notFound, writeBatch, type Obj } from './masters';
import { createMonth, resetDept, startDept } from './months';
import { submitNode } from './distribution';
import { ADMINS, CDS, notifySql, type NotifyText } from './notify';
import { getRules } from './rulesSettings';

const MAX_VALUE = 1_000_000_000;
/** calc_json is limited well below D1's 2 MB per value. */
const MAX_CALC_JSON = 1_800_000;

export const NT_MODES = ['aop', 'pack', 'dept', 'leaf', 'ops'] as const;
export type NtMode = (typeof NT_MODES)[number];

export type CdStatus = 'draft' | 'with_cd' | 'submitted' | 'returned';
export type HeadStatus = 'draft' | 'pending' | 'approved' | 'returned';

export type CycleSettings = {
  /** The Commercial Director step (on by default). Off: Admin uploads the department target directly. */
  cdStep: boolean;
  /** Due dates (YYYY-MM-DD) per level; defaults: Head +2 days, Manager +4, Supervisor +6 from opening. */
  deadlines: { head: string | null; manager: string | null; supervisor: string | null };
  /** Months averaged for the splits (default: the 3 before the target month). */
  avgMonths: string[];
  /**
   * Step 2 option: New Target from the AOP of the month, by pack, by pack &
   * department, (Key Accounts) by pack, KAM & KAE, or (Key Accounts) from the
   * Operation target of the linked departments (MT, Non Retail) plus an uplift.
   */
  ntMode: NtMode;
  /** With the AOP option: the AOP by pack only (goes to the CD), or by pack and department (already split, no CD). */
  aopBy?: 'pack' | 'dept';
  /** Key Accounts: the admin's note on the previous targets (for reference in the calculation). */
  note?: string;
  /** Key Accounts: the uplift over the Operation target, from and to (%). */
  uplift?: { min: number; max: number };
  /**
   * The CAP % nobody may exceed when they change a target (the Commercial
   * Director's New Target per pack, and every level's distribution). Saving
   * it sets the cap of every level in the distribution rules.
   */
  capPct: number | null;
  /** PAGO forecast closing set by the Admin before the send to the CD: days with sales and days left. */
  pagoFc?: { on: boolean; done: number; left: number } | null;
  /** Key Accounts calculator: the ratio % typed per department (instead of KA sales ÷ Operation sales), and the split basis. */
  kaRatio?: Record<string, number>;
  kaMethod?: 'mix' | 'avg' | 'sum';
  /** Key Accounts: use the ratio (Key Account sales ÷ Operation sales) on the Operation target (off: the Operation target as it is). */
  kaUseRatio?: boolean;
  /** Key Accounts: the months of the TT sales whose average is added to each KAM. */
  kaTtMonths?: string[];
  /**
   * Key Accounts: how each department's target is built. 'tt': the Operation target plus the TT sales of its
   * KAMs, no uplift (MT). 'uplift': the Operation target × the ratio, plus the uplift (HoReCa).
   */
  kaPlan?: Record<string, 'tt' | 'uplift'>;
  /** The Head may distribute for the whole team (Managers then Supervisors; KAMs then KAEs), not only to the Managers. */
  headTeam?: boolean;
};

/** The Commercial Director's work (CD tabs 1-3). */
export type { CdWork };

export type CycleDto = {
  ws: Workspace;
  period: string;
  settings: CycleSettings;
  cdStatus: CdStatus;
  cdComment: string | null;
  cd: CdWork | null;
  /** Department target per pack used by the calculator (CD final, or uploaded with the CD step off). */
  dept: Record<string, Record<string, number>> | null;
  calcDepts: string[];
  calcNotes: unknown;
  version: number;
  updatedAt: string;
  monthId: number | null;
  heads: HeadDto[];
  /** Workflow progress per department: nodes by status. */
  progress: Record<string, { waiting: number; in_progress: number; submitted: number }>;
  /** Open shift: the CD moves cases between departments after the send to the Heads. */
  shift: { at: string } | null;
};

export type HeadDto = {
  deptId: number; code: string; name: string; status: HeadStatus; sentTotal: number | null; sentByCategory: Record<string, number> | null;
  sentAt: string | null; decidedAt: string | null; comment: string | null; monthState: string | null;
  rootNodeId: number | null; headUserId: number | null; headName: string | null;
};

type CycleRow = {
  ws: Workspace; period: string; settings_json: string; cd_status: CdStatus; cd_comment: string | null; cd_json: string | null;
  dept_json: string | null; calc_depts: string | null; calc_notes: string | null; version: number; updated_at: string; shift_json: string | null;
};

// ---------- helpers ----------

function addDays(period: string, days: number): string {
  const d = new Date(`${period}-01T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days - 1);
  return d.toISOString().slice(0, 10);
}

function prevMonths(period: string, n: number): string[] {
  const [y, m] = period.split('-').map(Number) as [number, number];
  const out: string[] = [];
  for (let i = n; i >= 1; i--) {
    const idx = y * 12 + (m - 1) - i;
    out.push(`${Math.floor(idx / 12)}-${String((idx % 12) + 1).padStart(2, '0')}`);
  }
  return out;
}

export function defaultSettings(period: string): CycleSettings {
  return {
    cdStep: true,
    deadlines: { head: addDays(period, 2), manager: addDays(period, 4), supervisor: addDays(period, 6) },
    avgMonths: prevMonths(period, 3),
    ntMode: 'pack',
    capPct: null,
  };
}

function parseJson<T>(s: string | null): T | null {
  if (s === null) return null;
  try {
    return JSON.parse(s) as T;
  } catch {
    return null;
  }
}

const isCd = (u: SessionUser, ws: Workspace) => u.cd.includes(ws);
const isAdmin = (u: SessionUser) => u.role === 'admin';
const conflict = (detail: string) => new ApiError(409, { error: 'conflict', detail });

function whole(n: unknown, where: string): number {
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n > MAX_VALUE) throw bad(`${where} must be a whole number of at least 0`);
  return n;
}

function packGrid(v: unknown, where: string): Record<string, number> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw bad(`${where} must be an object of pack to cases`);
  const out: Record<string, number> = {};
  for (const [k, n] of Object.entries(v as Obj)) out[k] = whole(n, `${where} ${k}`);
  return out;
}

async function cycleRow(db: D1Database, ws: Workspace, period: string): Promise<CycleRow | null> {
  return one<CycleRow>(db,
    `SELECT ws, period, settings_json, cd_status, cd_comment, cd_json, dept_json,
            (SELECT json_group_array(key) FROM json_each(COALESCE(calc_json, '{}'))) AS calc_depts, calc_notes, version, updated_at, shift_json
     FROM cycles WHERE ws = ? AND period = ?`, ws, period);
}

async function requireCycle(db: D1Database, ws: Workspace, period: string): Promise<CycleRow> {
  const c = await cycleRow(db, ws, period);
  if (!c) throw new ApiError(404, { error: 'not_found', detail: `the ${ws === 'ka' ? 'Key Account' : 'Operation'} cycle of ${period} is not open yet: open it in step 1` });
  return c;
}

/** Version-guarded cycle UPDATE; `sets` are SQL assignments with their args. */
function updateCycle(db: D1Database, ws: Workspace, period: string, version: number, sets: string, args: (string | number | null)[]): D1PreparedStatement {
  return db.prepare(
    `UPDATE cycles SET ${sets}, version = version + 1, updated_at = ? WHERE ws = ? AND period = ? AND version = ?`,
  ).bind(...args, new Date().toISOString(), ws, period, version);
}

function checkApplied(res: D1Result[], idx = 0): void {
  if ((res[idx]!.meta.changes ?? 0) !== 1) throw new ApiError(409, { error: 'stale' });
}

const txt = (en: string, ar: string): NotifyText => ({ en, ar });

// ---------- read ----------

export async function getCycle(db: D1Database, user: SessionUser, ws: Workspace, periodRaw: string): Promise<CycleDto> {
  const period = parseMonth(periodRaw, 'period');
  const c = await cycleRow(db, ws, period);
  const m = await one<{ id: number }>(db, `SELECT id FROM months WHERE period = ?`, period);
  const heads = await all<{
    id: number; code: string; name: string; status: HeadStatus | null; sent_total: number | null; sent_json: string | null;
    sent_at: string | null; decided_at: string | null; comment: string | null; state: string | null; root_id: number | null;
    head_user_id: number | null; head_name: string | null;
  }>(db,
    `SELECT d.id, d.code, d.name, h.status, h.sent_total, h.sent_json, h.sent_at, h.decided_at, h.comment,
            md.state, r.id AS root_id, r.manager_user_id AS head_user_id, u.name AS head_name
     FROM departments d
     LEFT JOIN head_approvals h ON h.period = ? AND h.dept_id = d.id
     LEFT JOIN month_depts md ON md.month_id = ? AND md.dept_id = d.id
     LEFT JOIN nodes r ON r.dept_id = d.id AND r.parent_id IS NULL
     LEFT JOIN users u ON u.id = r.manager_user_id
     WHERE d.workspace = ? ORDER BY d.sort, d.code`, period, m?.id ?? -1, ws);
  const prog = m ? await all<{ dept_id: number; status: string; n: number }>(db,
    `SELECT mn.dept_id, mn.status, COUNT(*) AS n FROM month_nodes mn JOIN departments d ON d.id = mn.dept_id
     WHERE mn.month_id = ? AND d.workspace = ? GROUP BY mn.dept_id, mn.status`, m.id, ws) : [];
  const progress: CycleDto['progress'] = {};
  for (const p of prog) {
    const e = (progress[String(p.dept_id)] ??= { waiting: 0, in_progress: 0, submitted: 0 });
    if (p.status === 'waiting' || p.status === 'in_progress' || p.status === 'submitted') e[p.status] = p.n;
  }

  const full = isAdmin(user) || isCd(user, ws);
  const headList: HeadDto[] = heads
    .filter((h) => full || h.head_user_id === user.id)
    .map((h) => ({
      deptId: h.id, code: h.code, name: h.name, status: h.status ?? 'draft', sentTotal: h.sent_total,
      sentByCategory: parseJson<Record<string, number>>(h.sent_json), sentAt: h.sent_at, decidedAt: h.decided_at, comment: h.comment,
      monthState: h.state, rootNodeId: h.root_id, headUserId: h.head_user_id, headName: h.head_name,
    }));
  if (!full && headList.length === 0 && !m) throw forbidden();
  const settings = c ? { ...defaultSettings(period), ...parseJson<CycleSettings>(c.settings_json) } : defaultSettings(period);
  if (ws === 'ka' && !c) settings.ntMode = 'ops';
  settings.cdStep = cdStepOf(ws, settings);
  return {
    ws, period, settings,
    cdStatus: c?.cd_status ?? 'draft',
    cdComment: c?.cd_comment ?? null,
    // After the split was submitted, cases the Admin added to a department count in the CD's work too.
    cd: full ? followDept(c?.cd_status, parseJson<CdWork>(c?.cd_json ?? null), parseJson<Record<string, Record<string, number>>>(c?.dept_json ?? null)) : null,
    dept: full ? parseJson<Record<string, Record<string, number>>>(c?.dept_json ?? null) : null,
    calcDepts: parseJson<string[]>(c?.calc_depts ?? null) ?? [],
    calcNotes: full ? parseJson(c?.calc_notes ?? null) : null,
    version: c?.version ?? 0,
    updatedAt: c?.updated_at ?? '',
    monthId: m?.id ?? null,
    heads: headList,
    progress,
    shift: c?.shift_json ? { at: parseJson<{ at: string }>(c.shift_json)?.at ?? '' } : null,
  };
}

/** The applied route calculation as stored (`{deptId: {routeCode: {pack: cases}}}`), raw JSON. */
export async function getCalc(db: D1Database, user: SessionUser, ws: Workspace, periodRaw: string): Promise<string> {
  if (!isAdmin(user) && !isCd(user, ws)) throw forbidden();
  const period = parseMonth(periodRaw, 'period');
  const r = await one<{ calc_json: string | null }>(db, `SELECT calc_json FROM cycles WHERE ws = ? AND period = ?`, ws, period);
  return r?.calc_json ?? '{}';
}

/** Cycles of a workspace, newest first. */
export async function listCycles(db: D1Database, ws: Workspace): Promise<{ period: string; cdStatus: CdStatus; updatedAt: string }[]> {
  return all(db, `SELECT period, cd_status AS cdStatus, updated_at AS updatedAt FROM cycles WHERE ws = ? ORDER BY period DESC`, ws);
}

// ---------- Admin: open the cycle and its settings (step 1) ----------

function parseSettings(body: Obj, period: string): CycleSettings {
  const base = defaultSettings(period);
  const s = { ...base };
  if (body.cdStep !== undefined) {
    if (typeof body.cdStep !== 'boolean') throw bad('cdStep must be true or false');
    s.cdStep = body.cdStep;
  }
  if (body.ntMode !== undefined) {
    if (!(NT_MODES as readonly unknown[]).includes(body.ntMode)) throw bad(`ntMode must be one of ${NT_MODES.join(', ')}`);
    s.ntMode = body.ntMode as NtMode;
  }
  if (body.aopBy !== undefined && body.aopBy !== null) {
    if (body.aopBy !== 'pack' && body.aopBy !== 'dept') throw bad('aopBy must be pack or dept');
    s.aopBy = body.aopBy;
  }
  if (body.note !== undefined && body.note !== null) {
    if (typeof body.note !== 'string') throw bad('note must be a text');
    s.note = body.note.slice(0, 2000);
  }
  if (body.uplift !== undefined && body.uplift !== null) {
    const u = body.uplift as Obj;
    const pct = (v: unknown, f: string) => {
      if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 100) throw bad(`uplift.${f} must be a number from 0 to 100`);
      return v;
    };
    const min = pct(u?.min, 'min');
    const max = pct(u?.max, 'max');
    if (min > max) throw bad('uplift.min must not be above uplift.max');
    s.uplift = { min, max };
  }
  if (body.capPct !== undefined) {
    if (body.capPct !== null && (typeof body.capPct !== 'number' || !Number.isFinite(body.capPct) || body.capPct < 0 || body.capPct > 100)) {
      throw bad('capPct must be a number from 0 to 100');
    }
    s.capPct = body.capPct as number | null;
  }
  if (body.pagoFc !== undefined) {
    const f = body.pagoFc as Obj | null;
    const day = (v: unknown, k: string) => {
      if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 31) throw bad(`pagoFc.${k} must be a whole number from 0 to 31`);
      return v;
    };
    s.pagoFc = f === null ? null : { on: f?.on === true, done: day(f?.done, 'done'), left: day(f?.left, 'left') };
  }
  if (body.kaRatio !== undefined && body.kaRatio !== null) {
    const r = body.kaRatio as Obj;
    if (typeof r !== 'object' || Array.isArray(r)) throw bad('kaRatio must be an object of department to %');
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(r)) {
      if (!/^\d+$/.test(k)) throw bad('kaRatio: unknown department');
      if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0 || v > 1000) throw bad('kaRatio values must be a % above 0 and up to 1000');
      out[k] = v;
    }
    s.kaRatio = out;
  }
  if (body.kaMethod !== undefined && body.kaMethod !== null) {
    if (body.kaMethod !== 'mix' && body.kaMethod !== 'avg' && body.kaMethod !== 'sum') throw bad('kaMethod must be mix, avg or sum');
    s.kaMethod = body.kaMethod;
  }
  if (body.kaPlan !== undefined && body.kaPlan !== null) {
    const r = body.kaPlan as Obj;
    if (typeof r !== 'object' || Array.isArray(r)) throw bad('kaPlan must be an object of department to plan');
    const out: Record<string, 'tt' | 'uplift'> = {};
    for (const [k, v] of Object.entries(r)) {
      if (!/^\d+$/.test(k)) throw bad('kaPlan: unknown department');
      if (v !== 'tt' && v !== 'uplift') throw bad('kaPlan values must be tt or uplift');
      out[k] = v;
    }
    s.kaPlan = out;
  }
  if (body.kaUseRatio !== undefined) {
    if (typeof body.kaUseRatio !== 'boolean') throw bad('kaUseRatio must be true or false');
    s.kaUseRatio = body.kaUseRatio;
  }
  if (body.kaTtMonths !== undefined) {
    if (!Array.isArray(body.kaTtMonths) || body.kaTtMonths.length > 24) throw bad('kaTtMonths must list up to 24 months');
    s.kaTtMonths = [...new Set(body.kaTtMonths.map((m) => parseMonth(m, 'kaTtMonths')))].sort();
  }
  if (body.headTeam !== undefined) {
    if (typeof body.headTeam !== 'boolean') throw bad('headTeam must be true or false');
    s.headTeam = body.headTeam;
  }
  if (body.avgMonths !== undefined) {
    if (!Array.isArray(body.avgMonths) || body.avgMonths.length === 0 || body.avgMonths.length > 24) throw bad('avgMonths must list 1 to 24 months');
    s.avgMonths = [...new Set(body.avgMonths.map((m) => parseMonth(m, 'avgMonths')))].sort();
  }
  if (body.deadlines !== undefined) {
    const d = body.deadlines as Obj;
    if (!d || typeof d !== 'object') throw bad('deadlines must be an object');
    const date = (v: unknown, f: string) => {
      if (v === null) return null;
      if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) throw bad(`deadlines.${f} must be YYYY-MM-DD`);
      return v;
    };
    s.deadlines = { head: date(d.head ?? null, 'head'), manager: date(d.manager ?? null, 'manager'), supervisor: date(d.supervisor ?? null, 'supervisor') };
  }
  return s;
}

/** Creates the cycle (first save) or updates its settings. */
/** The cycle CAP % becomes the cap of every level of the distribution rules. */
async function capStatements(db: D1Database, cap: number | null): Promise<D1PreparedStatement[]> {
  if (cap === null) return [];
  const rules = await getRules(db);
  const next = { ...rules, enabled: true, caps: { head: cap, manager: cap, supervisor: cap, kam: cap } };
  return [
    db.prepare(`INSERT INTO settings(key, value) VALUES ('rules_json', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).bind(JSON.stringify(next)),
    db.prepare(`INSERT INTO settings(key, value) VALUES ('cap_pct', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).bind(String(cap)),
  ];
}

/**
 * Whether the cycle goes to the Commercial Director: Operation with a target
 * uploaded by pack or from the AOP (by pack, or by pack and department) does;
 * only a target uploaded by pack and department skips the CD. Key Accounts
 * never go to the CD.
 */
export function cdStepOf(ws: Workspace, s: Pick<CycleSettings, 'ntMode' | 'aopBy'>): boolean {
  return ws !== 'ka' && s.ntMode !== 'dept';
}

export async function saveSettings(db: D1Database, actorId: number, ws: Workspace, periodRaw: string, body: Obj): Promise<CycleSettings> {
  const period = parseMonth(periodRaw, 'period');
  const cur = await cycleRow(db, ws, period);
  const merged = { ...(cur ? parseJson<Obj>(cur.settings_json) ?? {} : {}), ...body };
  const settings = parseSettings(merged, period);
  // Key Accounts do not go to the Commercial Director: the target is built from the Operation target.
  if (ws === 'ka' && !cur && body.ntMode === undefined) settings.ntMode = 'ops';
  settings.cdStep = cdStepOf(ws, settings);
  const now = new Date().toISOString();
  const caps = body.capPct !== undefined ? await capStatements(db, settings.capPct) : [];
  if (!cur) {
    await writeBatch(db, [
      db.prepare(`INSERT INTO cycles(ws, period, settings_json, updated_at) VALUES (?, ?, ?, ?)`).bind(ws, period, JSON.stringify(settings), now),
      auditStatement(db, actorId, 'cycle.open', {}, { ws, period, settings }),
      ...caps,
    ], 'this cycle already exists');
    return settings;
  }
  if (cur.cd_status === 'with_cd' && !settings.cdStep) throw conflict('the target is with the Commercial Director: recall it first');
  const res = await writeBatch(db, [
    updateCycle(db, ws, period, cur.version, 'settings_json = ?', [JSON.stringify(settings)]),
    auditStatement(db, actorId, 'cycle.settings', {}, { ws, period, settings }),
    ...caps,
  ], 'conflict');
  checkApplied(res);
  // Deadlines of the month the cycle runs in (the final level's date).
  if (settings.deadlines.supervisor) {
    await db.prepare(`UPDATE months SET deadline = ? WHERE period = ?`).bind(settings.deadlines.supervisor, period).run();
  }
  return settings;
}

// ---------- Commercial Director step (section 5) ----------

export async function sendToCd(db: D1Database, actorId: number, ws: Workspace, periodRaw: string, body: Obj): Promise<void> {
  const period = parseMonth(periodRaw, 'period');
  const c = await requireCycle(db, ws, period);
  const settings = parseJson<CycleSettings>(c.settings_json) ?? defaultSettings(period);
  if (!cdStepOf(ws, settings)) throw conflict('the Commercial Director step is off in step 1 of this cycle: turn it on, or set the department target without the CD');
  if (c.cd_status === 'with_cd') throw conflict('the target is already with the Commercial Director: recall it first to send it again');
  if (c.cd_status === 'submitted') throw conflict('the Commercial Director already submitted the split: recall it first to send it again');
  // The starting New Target per pack (worked out by the browser from the uploads, first source found wins).
  const cd = parseJson<CdWork>(c.cd_json);
  let work: CdWork | null = cd;
  if (body.nt !== undefined) {
    const nt = packGrid(body.nt, 'nt');
    work = { nt, ntOk: false, dm: {}, splitNt: {}, basis: {}, gm: {}, colJ: {}, ...(cd ? { gm: cd.gm, colJ: cd.colJ, avgMonths: cd.avgMonths } : {}) };
    if (cd && JSON.stringify(cd.nt) === JSON.stringify(nt)) work = { ...cd, ntOk: cd.ntOk };
  }
  if (!work || Object.keys(work.nt).length === 0) throw bad('there is no New Target per pack yet: complete step 2 (New Target) first');
  const res = await writeBatch(db, [
    updateCycle(db, ws, period, c.version, `cd_status = 'with_cd', cd_comment = NULL, cd_json = ?`, [JSON.stringify(work)]),
    auditStatement(db, actorId, 'cycle.cd_send', {}, { ws, period }),
    notifySql(db, CDS(ws).sql, CDS(ws).args, 'cd_sent',
      txt(`The ${period} target is waiting for your split.`, `هدف ${period} بانتظار توزيعك.`), `/cd/${ws}/${period}`),
  ], 'conflict');
  checkApplied(res);
}

/**
 * The Commercial Director opens the month's target when Admin has not sent it: the cycle is opened (default
 * settings) if needed and the target is with the CD, starting from the New Target per pack given (empty or AOP).
 * The CD then approves it back to Admin as usual.
 */
export async function startByCd(db: D1Database, user: SessionUser, ws: Workspace, periodRaw: string, body: Obj): Promise<void> {
  if (!isCd(user, ws)) throw forbidden();
  const period = parseMonth(periodRaw, 'period');
  const nt = packGrid(body.nt, 'nt');
  const work: CdWork = { nt, ntOk: false, dm: {}, splitNt: {}, basis: {}, gm: {}, colJ: {} };
  const now = new Date().toISOString();
  const note = notifySql(db, ADMINS, [], 'cd_sent',
    txt(`The Commercial Director opened the ${period} target.`, `فتح المدير التجاري هدف ${period}.`), `/admin/cycle/${ws}/${period}`);
  const cur = await cycleRow(db, ws, period);
  if (!cur) {
    const settings = defaultSettings(period);
    settings.cdStep = cdStepOf(ws, settings);
    if (!settings.cdStep) throw conflict('this workspace has no Commercial Director step');
    await writeBatch(db, [
      db.prepare(`INSERT INTO cycles(ws, period, settings_json, cd_status, cd_json, updated_at) VALUES (?, ?, ?, 'with_cd', ?, ?)`)
        .bind(ws, period, JSON.stringify(settings), JSON.stringify(work), now),
      auditStatement(db, user.id, 'cycle.cd_start', {}, { ws, period }),
      note,
    ], 'this cycle already exists');
    return;
  }
  const settings = parseJson<CycleSettings>(cur.settings_json) ?? defaultSettings(period);
  if (!cdStepOf(ws, settings)) throw conflict('the Commercial Director step is off in step 1 of this cycle');
  if (cur.cd_status === 'with_cd') throw conflict('the target is already with the Commercial Director');
  if (cur.cd_status === 'submitted') throw conflict('the Commercial Director already submitted this target');
  const res = await writeBatch(db, [
    updateCycle(db, ws, period, cur.version, `cd_status = 'with_cd', cd_comment = NULL, cd_json = ?`, [JSON.stringify(work)]),
    auditStatement(db, user.id, 'cycle.cd_start', {}, { ws, period }),
    note,
  ], 'conflict');
  checkApplied(res);
}

export async function recallFromCd(db: D1Database, actorId: number, ws: Workspace, periodRaw: string): Promise<void> {
  const period = parseMonth(periodRaw, 'period');
  const c = await requireCycle(db, ws, period);
  if (c.cd_status !== 'with_cd' && c.cd_status !== 'submitted') throw conflict(`the target is ${c.cd_status}`);
  // A shift with the CD is cancelled: the split the Heads have stays.
  if (c.shift_json && c.cd_status === 'with_cd') {
    const r = await writeBatch(db, [
      updateCycle(db, ws, period, c.version, `cd_status = 'submitted', cd_json = COALESCE(?, cd_json), shift_json = NULL`, [parseJson<{ cd?: string | null }>(c.shift_json)?.cd ?? null]),
      auditStatement(db, actorId, 'cycle.shift_cancel', {}, { ws, period }),
    ], 'conflict');
    checkApplied(r);
    return;
  }
  if (c.cd_status === 'submitted') {
    const sent = await one<{ n: number }>(db,
      `SELECT COUNT(*) AS n FROM head_approvals h JOIN departments d ON d.id = h.dept_id
       WHERE h.period = ? AND d.workspace = ? AND h.status IN ('pending', 'approved')`, period, ws);
    if (sent && sent.n > 0) throw conflict('the target was already sent to a Head of Department: restart those channels first');
  }
  const res = await writeBatch(db, [
    updateCycle(db, ws, period, c.version, `cd_status = 'draft'`, []),
    auditStatement(db, actorId, 'cycle.cd_recall', {}, { ws, period, from: c.cd_status }),
    notifySql(db, CDS(ws).sql, CDS(ws).args, 'cd_recalled',
      txt(`Admin recalled the ${period} target.`, `استرجع المسؤول هدف ${period}.`), `/cd/${ws}/${period}`),
  ], 'conflict');
  checkApplied(res);
}

// ---------- shift between departments after the send to the Heads ----------

/**
 * Admin: the target already went to the Heads and the CD needs to move cases
 * from one department to another. The CD's split opens again (the Heads keep
 * working meanwhile); after the CD submits, Admin re-sends the departments
 * whose target changed (resendShifted).
 */
/** The CD's work with the cases the Admin added to departments since the submit (see cdFollowDept). */
function followDept(status: string | null | undefined, cd: CdWork | null, dept: Record<string, Record<string, number>> | null): CdWork | null {
  return cd && status === 'submitted' ? cdFollowDept(cd, dept) : cd;
}

export async function shiftToCd(db: D1Database, actorId: number, ws: Workspace, periodRaw: string): Promise<void> {
  const period = parseMonth(periodRaw, 'period');
  const c = await requireCycle(db, ws, period);
  const settings = parseJson<CycleSettings>(c.settings_json) ?? defaultSettings(period);
  if (!cdStepOf(ws, settings)) throw conflict('this cycle has no Commercial Director step');
  if (c.cd_status !== 'submitted') throw conflict('the Commercial Director has not submitted the split yet');
  // The CD reopens the split with the cases the Admin added since (so a shift never loses them).
  const cdNow = followDept(c.cd_status, parseJson<CdWork>(c.cd_json), parseJson(c.dept_json));
  const cdJson = cdNow ? JSON.stringify(cdNow) : c.cd_json;
  const shift = { at: new Date().toISOString(), from: parseJson(c.dept_json) ?? {}, cd: cdJson };
  const res = await writeBatch(db, [
    updateCycle(db, ws, period, c.version, `cd_status = 'with_cd', cd_comment = NULL, shift_json = ?, cd_json = ?`, [JSON.stringify(shift), cdJson]),
    auditStatement(db, actorId, 'cycle.cd_shift', {}, { ws, period }),
    notifySql(db, CDS(ws).sql, CDS(ws).args, 'cd_sent',
      txt(`Admin sent the ${period} target back to shift cases between departments.`, `أعاد المسؤول هدف ${period} لنقل كميات بين الأقسام.`), `/cd/${ws}/${period}`),
  ], 'conflict');
  checkApplied(res);
}

/** Route targets of a department scaled to its new target, pack by pack, in whole cases (largest remainder). */
export function rescaleRoutes(routes: Record<string, Record<string, number>>, target: Record<string, number>): Record<string, Record<string, number>> {
  const names = Object.keys(routes);
  const out: Record<string, Record<string, number>> = Object.fromEntries(names.map((r) => [r, {}]));
  if (!names.length) return out;
  const totalOf = (r: string) => Object.values(routes[r] ?? {}).reduce((a, b) => a + b, 0);
  const packs = new Set([...Object.keys(target), ...names.flatMap((r) => Object.keys(routes[r] ?? {}))]);
  for (const p of packs) {
    const t = Math.max(0, Math.round(target[p] ?? 0));
    if (t === 0) continue;
    let w = names.map((r) => routes[r]?.[p] ?? 0);
    if (!w.some((x) => x > 0)) w = names.map(totalOf);
    if (!w.some((x) => x > 0)) w = names.map(() => 1);
    const sum = w.reduce((a, b) => a + b, 0);
    const raw = w.map((x) => (t * x) / sum);
    const base = raw.map(Math.floor);
    let left = t - base.reduce((a, b) => a + b, 0);
    const order = raw.map((x, i) => [x - base[i]!, i] as const).sort((a, b) => b[0] - a[0]);
    for (let k = 0; left > 0; k = (k + 1) % order.length, left--) base[order[k]![1]]! += 1;
    names.forEach((r, i) => { if (base[i]! > 0) out[r]![p] = base[i]!; });
  }
  return out;
}

/**
 * Admin, after the CD submitted the shift: every department whose target
 * changed gets its route targets scaled to the new target and is sent to its
 * Head again (restarted: the Head and the team start over on the new target).
 * Departments whose target did not change keep running as they are.
 */
export async function resendShifted(db: D1Database, env: Env, actorId: number, ws: Workspace, periodRaw: string): Promise<{ resent: string[]; unchanged: string[] }> {
  const period = parseMonth(periodRaw, 'period');
  const c = await requireCycle(db, ws, period);
  if (!c.shift_json) throw conflict('there is no shift to send');
  if (c.cd_status !== 'submitted') throw conflict('the Commercial Director has not submitted the shift yet');
  const dept = parseJson<Record<string, Record<string, number>>>(c.dept_json) ?? {};
  const calcRow = await one<{ calc_json: string | null }>(db, `SELECT calc_json FROM cycles WHERE ws = ? AND period = ?`, ws, period);
  const calc = parseJson<Record<string, Record<string, Record<string, number>>>>(calcRow?.calc_json ?? null) ?? {};
  const names = new Map((await all<{ id: number; name: string }>(db, `SELECT id, name FROM departments WHERE workspace = ?`, ws)).map((d) => [String(d.id), d.name]));
  const changed: string[] = [];
  const unchanged: string[] = [];
  for (const [d, routes] of Object.entries(calc)) {
    const sums: Record<string, number> = {};
    for (const g of Object.values(routes)) for (const [p, n] of Object.entries(g)) sums[p] = (sums[p] ?? 0) + n;
    const t = dept[d] ?? {};
    const same = [...new Set([...Object.keys(t), ...Object.keys(sums)])].every((p) => Math.round(t[p] ?? 0) === Math.round(sums[p] ?? 0));
    if (same) { unchanged.push(d); continue; }
    calc[d] = rescaleRoutes(routes, t);
    changed.push(d);
  }
  const res = await writeBatch(db, [
    updateCycle(db, ws, period, c.version, `calc_json = ?, shift_json = NULL`, [JSON.stringify(calc)]),
    auditStatement(db, actorId, 'cycle.shift_send', {}, { ws, period, changed }),
  ], 'conflict');
  checkApplied(res);
  for (const d of changed) {
    const h = await one<{ status: HeadStatus }>(db, `SELECT status FROM head_approvals WHERE period = ? AND dept_id = ?`, period, Number(d));
    if (h && (h.status === 'pending' || h.status === 'approved' || h.status === 'returned')) await restartHead(db, actorId, ws, period, Number(d));
    if (h && h.status !== 'draft') await sendToHead(db, actorId, ws, period, Number(d), env);
  }
  return { resent: changed.map((d) => names.get(d) ?? d), unchanged: unchanged.map((d) => names.get(d) ?? d) };
}

function parseCdWork(v: unknown): CdWork {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw bad('cd must be an object');
  const o = v as Obj;
  const nested = (x: unknown, where: string, depth: 1 | 2): Record<string, any> => {
    if (x === undefined) return {};
    if (!x || typeof x !== 'object' || Array.isArray(x)) throw bad(`${where} must be an object`);
    const out: Record<string, unknown> = {};
    for (const [k, inner] of Object.entries(x as Obj)) {
      out[k] = depth === 1 ? packGrid(inner, `${where}.${k}`) : nested(inner, `${where}.${k}`, 1);
    }
    return out;
  };
  const basis: Record<string, string> = {};
  if (o.basis !== undefined) {
    if (!o.basis || typeof o.basis !== 'object') throw bad('basis must be an object');
    for (const [k, b] of Object.entries(o.basis as Obj)) if (typeof b === 'string') basis[k] = b.slice(0, 40);
  }
  return {
    nt: packGrid(o.nt, 'nt'),
    ntOk: o.ntOk === true,
    dm: nested(o.dm, 'dm', 2) as CdWork['dm'],
    splitNt: o.splitNt === undefined ? {} : packGrid(o.splitNt, 'splitNt'),
    basis,
    gm: nested(o.gm, 'gm', 1) as CdWork['gm'],
    colJ: nested(o.colJ, 'colJ', 1) as CdWork['colJ'],
    ...(o.avgMonths === undefined ? {} : { avgMonths: parseAvgMonths(o.avgMonths) }),
    ...(o.packMonths === undefined || o.packMonths === null ? {} : { packMonths: parseAvgMonths(o.packMonths) }),
    ...(o.catT === undefined || o.catT === null ? {} : { catT: nested(o.catT, 'catT', 2) as CdWork['dm'] }),
    ...(o.pagoSrc === 'sales' || o.pagoSrc === 'fc' || o.pagoSrc === 'target' ? { pagoSrc: o.pagoSrc } : {}),
    ...(o.catFix === undefined || o.catFix === null ? {} : { catFix: packGrid(o.catFix, 'catFix') }),
    ...(o.method === 'avg' || o.method === 'mix' || o.method === 'sum' ? { method: o.method } : {}),
  };
}

function parseAvgMonths(v: unknown): string[] {
  if (!Array.isArray(v) || v.length > 24) throw bad('avgMonths must list at most 24 months');
  return [...new Set(v.map((m) => parseMonth(m, 'avgMonths')))].sort();
}

/** The CD saves the work in progress (version-checked). */
export async function saveCd(db: D1Database, user: SessionUser, ws: Workspace, periodRaw: string, body: Obj): Promise<{ version: number }> {
  if (!isCd(user, ws)) throw forbidden();
  const period = parseMonth(periodRaw, 'period');
  const c = await requireCycle(db, ws, period);
  if (c.cd_status !== 'with_cd') throw conflict('the target is not with the Commercial Director');
  if (body.version !== c.version) throw new ApiError(409, { error: 'stale' });
  const work = parseCdWork(body.cd);
  const res = await writeBatch(db, [updateCycle(db, ws, period, c.version, 'cd_json = ?', [JSON.stringify(work)])], 'conflict');
  checkApplied(res);
  return { version: c.version + 1 };
}

export async function returnFromCd(db: D1Database, user: SessionUser, ws: Workspace, periodRaw: string, body: Obj): Promise<void> {
  if (!isCd(user, ws)) throw forbidden();
  const period = parseMonth(periodRaw, 'period');
  const comment = typeof body.comment === 'string' ? body.comment.trim().slice(0, 2000) : '';
  if (!comment) throw bad('a comment is required to return the target');
  const c = await requireCycle(db, ws, period);
  if (c.cd_status !== 'with_cd') throw conflict('the target is not with the Commercial Director');
  const res = await writeBatch(db, [
    updateCycle(db, ws, period, c.version, `cd_status = 'returned', cd_comment = ?`, [comment]),
    auditStatement(db, user.id, 'cycle.cd_return', {}, { ws, period, comment }),
    notifySql(db, ADMINS, [], 'cd_returned',
      txt(`The Commercial Director returned the ${period} target: ${comment}`, `أعاد المدير التجاري هدف ${period}: ${comment}`), `/admin/cycle/${ws}/${period}`),
  ], 'conflict');
  checkApplied(res);
}

export { cdFinal, cdSubmitProblems, type PackCat };

async function packCategories(db: D1Database): Promise<PackCat> {
  const rows = await all<{ code: string; grp: string }>(db, `SELECT code, grp FROM packs`);
  return new Map(rows.map((r) => [r.code, r.grp]));
}

export async function submitCd(db: D1Database, user: SessionUser, ws: Workspace, periodRaw: string): Promise<{ dept: Record<string, Record<string, number>> }> {
  if (!isCd(user, ws)) throw forbidden();
  const period = parseMonth(periodRaw, 'period');
  const c = await requireCycle(db, ws, period);
  if (c.cd_status !== 'with_cd') throw conflict('the target is not with the Commercial Director');
  const saved = parseJson<CdWork>(c.cd_json);
  if (!saved) throw conflict('there is nothing to submit');
  // The CD changes the target freely: the New Target follows the split.
  const work = cdReconcile(saved);
  const depts = (await all<{ id: number }>(db, `SELECT id FROM departments WHERE workspace = ? ORDER BY id`, ws)).map((d) => String(d.id));
  const cats = await packCategories(db);
  const problems = cdSubmitProblems(work, cats, depts);
  // The CAP % is not applied to the Commercial Director (it limits the distribution levels only).
  if (problems.length) throw new ApiError(400, { error: 'invalid_request', detail: problems.join('; ') });
  const dept = cdFinal(work, cats, depts);
  const res = await writeBatch(db, [
    updateCycle(db, ws, period, c.version, `cd_status = 'submitted', cd_comment = NULL, dept_json = ?, cd_json = ?`, [JSON.stringify(dept), JSON.stringify(work)]),
    auditStatement(db, user.id, 'cycle.cd_submit', {}, { ws, period }),
    notifySql(db, ADMINS, [], 'cd_submitted',
      txt(`The Commercial Director submitted the ${period} split. You can calculate the route targets.`,
        `أرسل المدير التجاري توزيع ${period}. يمكنك حساب أهداف المسارات.`), `/admin/cycle/${ws}/${period}`),
  ], 'conflict');
  checkApplied(res);
  return { dept };
}

/** CD step off: Admin sets the department target directly (Pack rows x department). */
export async function setDeptTarget(db: D1Database, actorId: number, ws: Workspace, periodRaw: string, body: Obj): Promise<void> {
  const period = parseMonth(periodRaw, 'period');
  const c = await requireCycle(db, ws, period);
  const settings = parseJson<CycleSettings>(c.settings_json) ?? defaultSettings(period);
  if (cdStepOf(ws, settings)) throw conflict('the Commercial Director step is on: the department target comes from the CD');
  const raw = body.dept;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw bad('dept must be an object of department id to packs');
  const ids = new Set((await all<{ id: number }>(db, `SELECT id FROM departments WHERE workspace = ?`, ws)).map((d) => String(d.id)));
  const dept: Record<string, Record<string, number>> = {};
  for (const [k, g] of Object.entries(raw as Obj)) {
    if (!ids.has(k)) throw bad(`department ${k} is not in this workspace`);
    dept[k] = packGrid(g, `dept ${k}`);
  }
  const res = await writeBatch(db, [
    updateCycle(db, ws, period, c.version, 'dept_json = ?', [JSON.stringify(dept)]),
    auditStatement(db, actorId, 'cycle.dept_target', {}, { ws, period }),
  ], 'conflict');
  checkApplied(res);
}

// ---------- Admin: calculate and apply (section 6, step D) ----------

/**
 * Stores the calculated route targets. Departments already sent (pending or
 * approved) keep their stored calculation. Each department's routes must add
 * up exactly to its department target per pack, and be routes of that
 * department.
 */
export async function applyCalc(db: D1Database, actorId: number, ws: Workspace, periodRaw: string, body: Obj): Promise<{ applied: string[]; kept: string[] }> {
  const period = parseMonth(periodRaw, 'period');
  const c = await requireCycle(db, ws, period);
  const dept = parseJson<Record<string, Record<string, number>>>(c.dept_json);
  if (!dept) throw conflict('there is no department target yet (the CD split, or the uploaded department target)');
  const raw = body.calc;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw bad('calc must be an object');
  const locked = new Set((await all<{ dept_id: number }>(db,
    `SELECT h.dept_id FROM head_approvals h JOIN departments d ON d.id = h.dept_id
     WHERE h.period = ? AND d.workspace = ? AND h.status IN ('pending', 'approved')`, period, ws)).map((r) => String(r.dept_id)));
  const routesOf = new Map<string, Set<string>>();
  for (const l of await all<{ dept_id: number; route_code: string }>(db,
    `SELECT l.dept_id, l.route_code FROM leaves l JOIN departments d ON d.id = l.dept_id WHERE d.workspace = ?`, ws)) {
    const k = String(l.dept_id);
    if (!routesOf.has(k)) routesOf.set(k, new Set());
    routesOf.get(k)!.add(l.route_code);
  }
  const stored = (await one<{ calc_json: string | null }>(db, `SELECT calc_json FROM cycles WHERE ws = ? AND period = ?`, ws, period))?.calc_json;
  const next: Record<string, unknown> = parseJson<Record<string, unknown>>(stored ?? null) ?? {};
  const applied: string[] = [];
  const kept: string[] = [];
  for (const [d, routes] of Object.entries(raw as Obj)) {
    if (!(d in dept)) throw bad(`department ${d} has no department target`);
    if (locked.has(d)) { kept.push(d); continue; }
    if (!routes || typeof routes !== 'object' || Array.isArray(routes)) throw bad(`calc.${d} must be an object of route to packs`);
    const known = routesOf.get(d) ?? new Set<string>();
    const sums: Record<string, number> = {};
    for (const [r, g] of Object.entries(routes as Obj)) {
      if (!known.has(r)) throw bad(`route ${r} is not a route of department ${d}`);
      for (const [p, n] of Object.entries(packGrid(g, `calc.${d}.${r}`))) sums[p] = (sums[p] ?? 0) + n;
    }
    // Admin may lower a pack (editing the recommended target) but never go over the department target.
    const target = dept[d]!;
    for (const p of new Set([...Object.keys(target), ...Object.keys(sums)])) {
      if ((sums[p] ?? 0) > (target[p] ?? 0)) throw bad(`department ${d}: routes of ${p} add up to ${sums[p] ?? 0}, over the department target ${target[p] ?? 0}`);
    }
    next[d] = routes;
    applied.push(d);
  }
  // Departments no longer in this workspace, and routes that moved to another department, are dropped:
  // a route is counted under one department only.
  for (const k of Object.keys(next)) {
    const known = routesOf.get(k);
    const routes = next[k];
    if (!known || !routes || typeof routes !== 'object') { delete next[k]; continue; }
    for (const r of Object.keys(routes as Obj)) if (!known.has(r)) delete (routes as Obj)[r];
  }
  const json = JSON.stringify(next);
  if (json.length > MAX_CALC_JSON) throw new ApiError(413, { error: 'too_many_rows', detail: 'the calculation is too large' });
  // Key Account: the "where your target comes from" parts of a department kept (already with its Head) stay as sent.
  if (kept.length && body.notes && typeof body.notes === 'object' && (body.notes as Obj).parts && typeof (body.notes as Obj).parts === 'object') {
    const old = parseJson<{ parts?: Record<string, unknown> }>(c.calc_notes)?.parts ?? {};
    const parts = (body.notes as Obj).parts as Record<string, unknown>;
    for (const d of kept) for (const r of routesOf.get(d) ?? []) { if (old[r] !== undefined) parts[r] = old[r]; else delete parts[r]; }
  }
  // Notes too long to keep whole are left out (a cut would not be JSON any more).
  const nj = body.notes === undefined ? null : JSON.stringify(body.notes);
  const notes = nj !== null && nj.length <= 1_500_000 ? nj : null;
  const res = await writeBatch(db, [
    updateCycle(db, ws, period, c.version, 'calc_json = ?, calc_notes = COALESCE(?, calc_notes)', [json, notes]),
    auditStatement(db, actorId, 'cycle.calc_apply', {}, { ws, period, applied, kept }),
  ], 'conflict');
  checkApplied(res);
  return { applied, kept };
}

// ---------- Admin -> Head of Department (sections 3 and 7) ----------

async function deptOfWs(db: D1Database, ws: Workspace, deptId: number): Promise<{ id: number; name: string }> {
  const d = await one<{ id: number; name: string }>(db, `SELECT id, name FROM departments WHERE id = ? AND workspace = ?`, deptId, ws);
  if (!d) throw notFound();
  return d;
}

/**
 * Sends the calculated target of one department to its Head: opens the month
 * when needed, loads every route of the department into it (the full grid,
 * missing packs = 0, salesman ID from the latest previous target), and marks
 * the Head's approval pending.
 */
export async function sendToHead(db: D1Database, actorId: number, ws: Workspace, periodRaw: string, deptId: number, env?: Env): Promise<{ monthId: number }> {
  const period = parseMonth(periodRaw, 'period');
  await deptOfWs(db, ws, deptId);
  const c = await requireCycle(db, ws, period);
  const settings = parseJson<CycleSettings>(c.settings_json) ?? defaultSettings(period);
  if (cdStepOf(ws, settings) && c.cd_status !== 'submitted') throw conflict('the Commercial Director has not submitted the split yet');
  const head = await one<{ status: HeadStatus }>(db, `SELECT status FROM head_approvals WHERE period = ? AND dept_id = ?`, period, deptId);
  if (head && (head.status === 'pending' || head.status === 'approved')) throw conflict(`already ${head.status}: restart the channel first`);
  const calcRow = await one<{ j: string | null }>(db,
    `SELECT json_extract(calc_json, '$."' || ? || '"') AS j FROM cycles WHERE ws = ? AND period = ?`, String(deptId), ws, period);
  const calc = parseJson<Record<string, Record<string, number>>>(calcRow?.j ?? null);
  if (!calc) throw conflict('calculate and apply the route targets for this department first');

  let m = await one<{ id: number; packs_json: string }>(db, `SELECT id, packs_json FROM months WHERE period = ?`, period);
  if (!m) {
    await createMonth(db, actorId, { period, deadline: settings.deadlines.supervisor });
    m = await one<{ id: number; packs_json: string }>(db, `SELECT id, packs_json FROM months WHERE period = ?`, period);
    if (!m) throw conflict('the month could not be opened');
  }
  const state = await one<{ state: string }>(db, `SELECT state FROM month_depts WHERE month_id = ? AND dept_id = ?`, m.id, deptId);
  if (state && state.state !== 'loading') throw conflict('this department is already running in the month: restart the channel first');
  await linkPeople(db, ws, deptId);
  // A clean slate for this department (earlier send, returned target) with the live tree.
  await resetDept(db, actorId, m.id, deptId);

  const snap = JSON.parse(m.packs_json) as { code: string; grp: string; sort: number }[];
  // Packs turned on after the month was opened: added to the month's pack list now.
  const wanted = new Set<string>();
  for (const g of Object.values(calc)) for (const [p, n] of Object.entries(g)) if (n > 0) wanted.add(p);
  const missing = [...wanted].filter((p) => !snap.some((x) => x.code === p));
  if (missing.length) {
    const found = await all<{ code: string; grp: string; sort: number }>(db,
      `SELECT code, grp, sort FROM packs WHERE code IN (SELECT value FROM json_each(?))`, JSON.stringify(missing));
    const unknown = missing.filter((p) => !found.some((f) => f.code === p));
    if (unknown.length) throw conflict(`pack ${unknown.join(', ')} is not in the pack list (Settings › Packs): add it there, or recalculate without it`);
    snap.push(...found);
    snap.sort((a, b) => a.sort - b.sort || a.code.localeCompare(b.code));
    await db.prepare(`UPDATE months SET packs_json = ? WHERE id = ?`).bind(JSON.stringify(snap), m.id).run();
  }
  const codes = snap.map((p) => p.code);
  const codeSet = new Set(codes);
  const leaves = await all<{ id: number; node_id: number; route_code: string; delivery_system: string }>(db,
    `SELECT l.id, l.node_id, l.route_code, l.delivery_system FROM leaves l
     WHERE l.dept_id = ? AND EXISTS (SELECT 1 FROM month_nodes mn WHERE mn.month_id = ? AND mn.node_id = l.node_id)`, deptId, m.id);
  if (leaves.length === 0) throw conflict('this department has no routes in the hierarchy');
  const byRoute = new Map(leaves.map((l) => [l.route_code, l]));
  for (const [r, g] of Object.entries(calc)) {
    if (!byRoute.has(r)) throw conflict(`route ${r} is no longer in this department's hierarchy: recalculate`);
    for (const [p, n] of Object.entries(g)) if (n > 0 && !codeSet.has(p)) throw conflict(`pack ${p} is not active in the month ${period}`);
  }
  const cats = await packCategories(db);
  const byCat: Record<string, number> = {};
  let total = 0;
  const rows = leaves.map((l) => {
    const g = calc[l.route_code] ?? {};
    const values: Record<string, number> = {};
    for (const p of codes) {
      const n = g[p] ?? 0;
      values[p] = n;
      total += n;
      const cat = cats.get(p) ?? 'Other';
      byCat[cat] = (byCat[cat] ?? 0) + n;
    }
    return { leaf_id: l.id, node_id: l.node_id, delivery_system: l.delivery_system, route_code: l.route_code, values_json: JSON.stringify(values) };
  });
  // Salesman IDs of an uploaded MTFL file win over the previous target's.
  const sm = parseJson<{ source?: string; salesmen?: Record<string, unknown> }>(c.calc_notes)?.salesmen;
  const uploadedSalesmen: Record<string, string> = {};
  if (sm && typeof sm === 'object') for (const [r, v] of Object.entries(sm)) if (typeof v === 'string' && v && !r.includes('"')) uploadedSalesmen[r] = v;
  const now = new Date().toISOString();
  const fileId = `(SELECT MAX(id) FROM month_files WHERE month_id = ? AND dept_id = ?)`;
  await writeBatch(db, [
    db.prepare(`INSERT INTO month_files(month_id, dept_id, name, sheet1_json, uploaded_by, uploaded_at) VALUES (?, ?, ?, NULL, ?, ?)`)
      .bind(m.id, deptId, `Calculated target ${period}`, actorId, now),
    db.prepare(
      `INSERT INTO month_leaves(month_id, leaf_id, node_id, dept_id, file_id, delivery_system, route_code, salesman_id, values_json)
       SELECT ?, json_extract(value, '$.leaf_id'), json_extract(value, '$.node_id'), ?, ${fileId},
              json_extract(value, '$.delivery_system'), json_extract(value, '$.route_code'),
              COALESCE(json_extract(?, '$."' || json_extract(value, '$.route_code') || '"'),
                (SELECT json_extract(dr.extra_json, '$.salesmanId') FROM data_routes dr
                WHERE dr.ws = ? AND dr.kind = 'prev_target' AND dr.route_code = json_extract(value, '$.route_code')
                ORDER BY dr.month DESC LIMIT 1)),
              json_extract(value, '$.values_json')
       FROM json_each(?) WHERE true`,
    ).bind(m.id, deptId, m.id, deptId, JSON.stringify(uploadedSalesmen), ws, JSON.stringify(rows)),
    db.prepare(
      `INSERT INTO head_approvals(period, dept_id, status, sent_total, sent_json, sent_at, decided_at, comment)
       VALUES (?, ?, 'pending', ?, ?, ?, NULL, NULL)
       ON CONFLICT(period, dept_id) DO UPDATE SET status = 'pending', sent_total = excluded.sent_total, sent_json = excluded.sent_json,
         sent_at = excluded.sent_at, decided_at = NULL, comment = NULL, head_pct = NULL, head_total = NULL, head_tt_json = NULL`,
    ).bind(period, deptId, total, JSON.stringify(byCat), now),
    auditStatement(db, actorId, 'cycle.head_send', { monthId: m.id }, { ws, period, deptId, total }),
    notifySql(db, `SELECT manager_user_id FROM nodes WHERE dept_id = ? AND parent_id IS NULL`, [deptId], 'head_sent',
      txt(`Your ${period} target (${total.toLocaleString('en-US')} cases) is waiting for your approval. Due: ${settings.deadlines.head ?? '-'}.`,
        `هدف ${period} (${total.toLocaleString('en-US')} صندوق) بانتظار موافقتك. الموعد: ${settings.deadlines.head ?? '-'}.`),
      `/approve/${ws}/${period}`),
  ], 'conflict');
  // The Head reviews and distributes to the managers before approving: their turn opens now.
  if (env) await startDept(db, env, actorId, m.id, deptId);
  return { monthId: m.id };
}

/**
 * One send for both workspaces: sending an Operation department also sends the
 * Key Account department(s) linked to it, so the Head gets both targets at once.
 * A linked Key Account department is sent when its target is calculated and it
 * is not already with the Head; otherwise the reason is reported back.
 */
export async function sendToHeadAll(db: D1Database, actorId: number, ws: Workspace, periodRaw: string, deptId: number, env?: Env):
  Promise<{ monthId: number; ka: { deptId: number; name: string; sent: boolean; reason?: string }[] }> {
  const r = await sendToHead(db, actorId, ws, periodRaw, deptId, env);
  const ka: { deptId: number; name: string; sent: boolean; reason?: string }[] = [];
  if (ws !== 'ops') return { ...r, ka };
  const period = parseMonth(periodRaw, 'period');
  const linked = await all<{ id: number; name: string }>(db,
    `SELECT id, name FROM departments WHERE workspace = 'ka' AND ops_dept_id = ? ORDER BY sort, code`, deptId);
  for (const d of linked) {
    const h = await one<{ status: HeadStatus }>(db, `SELECT status FROM head_approvals WHERE period = ? AND dept_id = ?`, period, d.id);
    if (h && (h.status === 'pending' || h.status === 'approved')) { ka.push({ deptId: d.id, name: d.name, sent: false, reason: `already ${h.status}` }); continue; }
    try {
      await sendToHead(db, actorId, 'ka', period, d.id, env);
      ka.push({ deptId: d.id, name: d.name, sent: true });
    } catch (x) {
      ka.push({ deptId: d.id, name: d.name, sent: false, reason: x instanceof Error ? x.message : String(x) });
    }
  }
  return { ...r, ka };
}

/**
 * Before a send: the Key Account Head is the linked Operation Head, and every
 * person without an account gets the active account of the same name. A Head
 * nobody can sign in as is refused (nobody would receive the target).
 */
async function linkPeople(db: D1Database, ws: Workspace, deptId: number): Promise<void> {
  if (ws === 'ka') {
    await db.prepare(
      `UPDATE nodes SET manager_user_id = (SELECT o.manager_user_id FROM nodes o JOIN departments k ON k.ops_dept_id = o.dept_id
                                           WHERE k.id = nodes.dept_id AND o.parent_id IS NULL)
       WHERE dept_id = ? AND parent_id IS NULL
         AND (SELECT o.manager_user_id FROM nodes o JOIN departments k ON k.ops_dept_id = o.dept_id WHERE k.id = nodes.dept_id AND o.parent_id IS NULL) IS NOT NULL`,
    ).bind(deptId).run();
  }
  await db.prepare(
    `UPDATE nodes SET manager_user_id = (SELECT MIN(u.id) FROM users u WHERE u.active = 1 AND lower(trim(u.name)) = lower(trim(nodes.name)))
     WHERE dept_id = ? AND manager_user_id IS NULL
       AND (SELECT COUNT(*) FROM users u WHERE u.active = 1 AND lower(trim(u.name)) = lower(trim(nodes.name))) = 1`,
  ).bind(deptId).run();
  const root = await one<{ name: string; u: number | null }>(db, `SELECT name, manager_user_id AS u FROM nodes WHERE dept_id = ? AND parent_id IS NULL`, deptId);
  if (root && root.u === null) {
    throw conflict(ws === 'ka'
      ? `${root.name} has no Head account: link this Key Account department to its Operation Head (Key Account cycle › Setup), or create the account in Users`
      : `${root.name} has no account: create the accounts in Users first`);
  }
}

/** People of a department who cannot sign in (no account): they would not receive their turn. */
export async function peopleWithoutAccount(db: D1Database, ws: Workspace): Promise<Record<string, string[]>> {
  const rows = await all<{ dept_id: number; name: string }>(db,
    `SELECT n.dept_id, n.name FROM nodes n JOIN departments d ON d.id = n.dept_id
     WHERE d.workspace = ? AND n.manager_user_id IS NULL
       AND NOT EXISTS (SELECT 1 FROM users u WHERE u.active = 1 AND lower(trim(u.name)) = lower(trim(n.name)))
     ORDER BY n.name`, ws);
  const out: Record<string, string[]> = {};
  for (const r of rows) (out[String(r.dept_id)] ??= []).push(r.name);
  return out;
}

async function headContext(db: D1Database, user: SessionUser, ws: Workspace, period: string, deptId: number) {
  await deptOfWs(db, ws, deptId);
  const h = await one<{ status: HeadStatus; root_manager: number | null; month_id: number | null }>(db,
    `SELECT h.status, (SELECT manager_user_id FROM nodes WHERE dept_id = h.dept_id AND parent_id IS NULL) AS root_manager,
            (SELECT id FROM months WHERE period = h.period) AS month_id
     FROM head_approvals h WHERE h.period = ? AND h.dept_id = ?`, period, deptId);
  if (!h) throw notFound();
  if (h.root_manager !== user.id) throw forbidden();
  if (h.status !== 'pending') throw conflict(`the target is ${h.status}`);
  return h;
}

/**
 * One approval for both workspaces: approving the Operation target also
 * approves the linked Key Account target waiting for the same Head, so the
 * KAMs get their turn too. A Key Account target that cannot be approved is
 * reported back (the Head can approve it on its own card).
 */
export async function approveHeadAll(db: D1Database, env: Env, user: SessionUser, ws: Workspace, periodRaw: string, deptId: number): Promise<{ ka: { deptId: number; name: string; approved: boolean; reason?: string }[] }> {
  await approveHead(db, env, user, ws, periodRaw, deptId);
  const ka: { deptId: number; name: string; approved: boolean; reason?: string }[] = [];
  if (ws !== 'ops') return { ka };
  const period = parseMonth(periodRaw, 'period');
  const linked = await all<{ id: number; name: string }>(db,
    `SELECT d.id, d.name FROM departments d JOIN head_approvals h ON h.dept_id = d.id AND h.period = ?
     WHERE d.workspace = 'ka' AND d.ops_dept_id = ? AND h.status = 'pending' ORDER BY d.sort, d.code`, period, deptId);
  for (const d of linked) {
    try {
      await approveHead(db, env, user, 'ka', period, d.id);
      ka.push({ deptId: d.id, name: d.name, approved: true });
    } catch (x) {
      ka.push({ deptId: d.id, name: d.name, approved: false, reason: x instanceof Error ? x.message : String(x) });
    }
  }
  return { ka };
}

/** Head approves: the department starts and the Head's own split opens. */
export async function approveHead(db: D1Database, env: Env, user: SessionUser, ws: Workspace, periodRaw: string, deptId: number): Promise<void> {
  const period = parseMonth(periodRaw, 'period');
  const h = await headContext(db, user, ws, period, deptId);
  if (!h.month_id) throw conflict('the month is not open');
  const state = await one<{ state: string }>(db, `SELECT state FROM month_depts WHERE month_id = ? AND dept_id = ?`, h.month_id, deptId);
  if (state?.state === 'loading') {
    // Sent before the Head could distribute first: open the Head's turn (they distribute after approving).
    await startDept(db, env, user.id, h.month_id, deptId);
  } else {
    // Approving sends the Head's split (as saved on the distribution screen, else as sent) to the managers.
    const root = await one<{ node_id: number; status: string }>(db,
      `SELECT node_id, status FROM month_nodes WHERE month_id = ? AND dept_id = ? AND parent_id IS NULL`, h.month_id, deptId);
    if (root?.status === 'in_progress') await submitNode(db, env, h.month_id, root.node_id, user.id, 'draft', { asManager: true });
  }
  await markHeadApproved(db, user, ws, period, deptId, h.month_id);
}

async function markHeadApproved(db: D1Database, user: SessionUser, ws: Workspace, period: string, deptId: number, monthId: number): Promise<void> {
  await writeBatch(db, [
    db.prepare(`UPDATE head_approvals SET status = 'approved', decided_at = ? WHERE period = ? AND dept_id = ? AND status = 'pending'`)
      .bind(new Date().toISOString(), period, deptId),
    auditStatement(db, user.id, 'cycle.head_approve', { monthId }, { ws, period, deptId }),
    notifySql(db, ADMINS, [], 'head_approved',
      txt(`${user.name} approved the ${period} target.`, `وافق ${user.name} على هدف ${period}.`), `/admin/cycle/${ws}/${period}`),
  ], 'conflict');
}

/** After a submit on the distribution screen: the Head's own split approves a pending target. */
export async function approveOnRootSubmit(db: D1Database, user: SessionUser, monthId: number, nodeId: number): Promise<void> {
  const r = await one<{ dept_id: number; period: string; ws: Workspace; status: HeadStatus }>(db,
    `SELECT mn.dept_id, m.period, d.workspace AS ws, h.status FROM month_nodes mn
       JOIN months m ON m.id = mn.month_id JOIN departments d ON d.id = mn.dept_id
       JOIN head_approvals h ON h.period = m.period AND h.dept_id = mn.dept_id
      WHERE mn.month_id = ? AND mn.node_id = ? AND mn.parent_id IS NULL`, monthId, nodeId);
  if (r?.status === 'pending') await markHeadApproved(db, user, r.ws, r.period, r.dept_id, monthId);
}

/** Key Account: the linked Operation department's target total for the month (the floor of the Head's uplift), or null. */
async function kaOpsFloor(db: D1Database, period: string, kaDeptId: number): Promise<number | null> {
  const r = await one<{ j: string | null }>(db,
    `SELECT json_extract(c.dept_json, '$."' || k.ops_dept_id || '"') AS j FROM departments k JOIN cycles c ON c.ws = 'ops' AND c.period = ?
     WHERE k.id = ? AND k.ops_dept_id IS NOT NULL`, period, kaDeptId);
  const g = parseJson<Record<string, number>>(r?.j ?? null);
  return g ? Object.values(g).reduce((a, n) => a + (Number(n) || 0), 0) : null;
}

type Grid = Record<string, number>;
/** The TT the Head picked: the months and the cases they add per route and pack. */
type HeadTt = { months: string[]; byRoute: Record<string, Grid> };

/** The Head's month and root, checked: the target can change only before the Head distributes it. */
async function kaHeadTurn(db: D1Database, user: SessionUser, period: string, deptId: number): Promise<{ monthId: number; rootId: number }> {
  const h = await headContext(db, user, 'ka', period, deptId);
  if (!h.month_id) throw conflict('the month is not open');
  const root = await one<{ node_id: number; status: string }>(db,
    `SELECT node_id, status FROM month_nodes WHERE month_id = ? AND dept_id = ? AND parent_id IS NULL`, h.month_id, deptId);
  if (!root || root.status !== 'in_progress') throw conflict('the target can be changed only before you distribute it');
  return { monthId: h.month_id, rootId: root.node_id };
}

/** The Admin's calculation notes of the Key Account cycle: the TT per route and pack, the sales months, the TT months. */
async function kaNotes(db: D1Database, period: string): Promise<{ adminTt: Record<string, Grid>; months: string[]; ttMonths: string[] }> {
  const row = await one<{ n: string | null; s: string | null }>(db, `SELECT calc_notes AS n, settings_json AS s FROM cycles WHERE ws = 'ka' AND period = ?`, period);
  const n = parseJson<{ parts?: Record<string, Record<string, unknown>>; months?: unknown; ttMonths?: unknown }>(row?.n ?? null) ?? {};
  const st = parseJson<{ avgMonths?: unknown }>(row?.s ?? null) ?? {};
  const adminTt: Record<string, Grid> = {};
  for (const [r, g] of Object.entries(n.parts ?? {})) {
    if (!g || typeof g !== 'object') continue;
    for (const [p, v] of Object.entries(g)) if (Array.isArray(v) && Number(v[3])) (adminTt[r] ??= {})[p] = Number(v[3]);
  }
  const ms = (x: unknown) => (Array.isArray(x) ? x.filter((m): m is string => typeof m === 'string' && /^\d{4}-\d{2}$/.test(m)) : []);
  const months = ms(n.months).length ? ms(n.months) : ms(st.avgMonths);
  return { adminTt, months, ttMonths: ms(n.ttMonths) };
}

/** The TT average of the months for each KAM of the department, shared to the KAEs by their Key Account sales. */
async function deptTt(db: D1Database, period: string, deptId: number, months: string[]): Promise<{ byRoute: Record<string, Grid>; kams: { name: string; total: number }[]; unmatched: string[] }> {
  const org = await readOrg(db, 'ka');
  const sub = { nodes: org.nodes.filter((x) => x.deptId === deptId), leaves: org.leaves.filter((x) => x.deptId === deptId) };
  const tt = parseJson<Record<string, KamTtMonth>>(await readMonthData(db, 'ka', 'ka_tt_sales')) ?? {};
  const { months: salesMonths } = await kaNotes(db, period);
  const sales = new Map<string, Grid>();
  if (salesMonths.length) {
    for (const r of await all<{ route_code: string; values_json: string }>(db,
      `SELECT route_code, values_json FROM data_routes WHERE ws = 'ka' AND kind = 'sales' AND month IN (SELECT value FROM json_each(?))
         AND route_code IN (SELECT route_code FROM leaves WHERE dept_id = ?)`, JSON.stringify(salesMonths), deptId)) {
      const g = sales.get(r.route_code) ?? {};
      for (const [p, n] of Object.entries(parseJson<Grid>(r.values_json) ?? {})) g[p] = (g[p] ?? 0) + (Number(n) || 0);
      sales.set(r.route_code, g);
    }
  }
  const res = ttAddByRoute(sub, tt, months, (r) => sales.get(r) ?? {});
  const tot = (g: Grid) => Object.values(g).reduce((a, b) => a + b, 0);
  return { byRoute: res.byRoute, kams: res.kams.map((k) => ({ name: k.name, total: Math.round(tot(k.avg)) })), unmatched: res.unmatched.map((k) => k.name) };
}

/**
 * The Key Account Head's target from the Admin's (as sent): the part before the TT goes up or down by
 * `pct`, then the TT is added (the Head's TT months when picked, else the Admin's). Never below the
 * linked Operation department's target. `write`: saved, and the Head's split starts again from it.
 */
async function kaHeadRecompute(db: D1Database, user: SessionUser, period: string, deptId: number, pct: number, headTt: HeadTt | null, write: boolean, audit: string): Promise<{ total: number; floor: number | null; tt: number }> {
  const { monthId, rootId } = await kaHeadTurn(db, user, period, deptId);
  const calcRow = await one<{ j: string | null }>(db,
    `SELECT json_extract(calc_json, '$."' || ? || '"') AS j FROM cycles WHERE ws = 'ka' AND period = ?`, String(deptId), period);
  const calc = parseJson<Record<string, Grid>>(calcRow?.j ?? null) ?? {};
  const { adminTt } = await kaNotes(db, period);
  const leaves = await all<{ leaf_id: number; route_code: string; values_json: string }>(db,
    `SELECT leaf_id, route_code, values_json FROM month_leaves WHERE month_id = ? AND dept_id = ?`, monthId, deptId);
  const f = 1 + pct / 100;
  let tot = 0;
  let ttTot = 0;
  const rows = leaves.map((l) => {
    const now = parseJson<Grid>(l.values_json) ?? {};
    const sent = calc[l.route_code] ?? {};
    const was = adminTt[l.route_code] ?? {};
    const tt = headTt ? headTt.byRoute[l.route_code] ?? {} : was;
    const v: Grid = {};
    for (const p of Object.keys(now)) {
      const base = Math.max(0, (sent[p] ?? 0) - (was[p] ?? 0));
      const add = Math.max(0, Math.round(tt[p] ?? 0));
      v[p] = Math.max(0, Math.round(base * f)) + add;
      tot += v[p]!;
      ttTot += add;
    }
    return { id: l.leaf_id, v: JSON.stringify(v) };
  });
  const floor = await kaOpsFloor(db, period, deptId);
  if (!write) return { total: tot, floor, tt: ttTot };
  if (floor !== null && tot < floor) {
    throw new ApiError(400, { error: 'invalid_request', detail: `The Key Account target (${tot.toLocaleString('en-US')}) cannot be less than the Operation target (${floor.toLocaleString('en-US')}).` });
  }
  const changed = pct !== 0 || headTt !== null;
  await writeBatch(db, [
    db.prepare(
      `WITH j(id, v) AS MATERIALIZED (SELECT json_extract(value, '$.id'), json_extract(value, '$.v') FROM json_each(?))
       UPDATE month_leaves SET values_json = j.v FROM j WHERE month_leaves.month_id = ? AND month_leaves.leaf_id = j.id`,
    ).bind(JSON.stringify(rows), monthId),
    db.prepare(`UPDATE month_nodes SET baseline_json = NULL, draft_json = NULL, cats_json = NULL, split_json = NULL, version = version + 1
                WHERE month_id = ? AND node_id = ? AND status = 'in_progress'`).bind(monthId, rootId),
    db.prepare(`UPDATE head_approvals SET head_pct = ?, head_total = ?, head_tt_json = ? WHERE period = ? AND dept_id = ? AND status IN ('pending', 'approved')`)
      .bind(pct === 0 ? null : pct, changed ? tot : null, headTt ? JSON.stringify(headTt) : null, period, deptId),
    auditStatement(db, user.id, audit, { monthId }, { period, deptId, pct, total: tot, floor, ttMonths: headTt?.months ?? null }),
  ], 'conflict');
  return { total: tot, floor, tt: ttTot };
}

async function headState(db: D1Database, period: string, deptId: number): Promise<{ pct: number; tt: HeadTt | null }> {
  const r = await one<{ head_pct: number | null; head_tt_json: string | null }>(db, `SELECT head_pct, head_tt_json FROM head_approvals WHERE period = ? AND dept_id = ?`, period, deptId);
  return { pct: r?.head_pct ?? 0, tt: parseJson<HeadTt>(r?.head_tt_json ?? null) };
}

/**
 * Key Account: the Head raises (or lowers) the target the Admin sent by a % on every pack and KAE, before
 * approving. Never below the linked Operation department's target. Recomputed from the target as sent,
 * so 0 % goes back to it (the TT stays as added). The Head's split starts again from the new numbers.
 */
export async function headUplift(db: D1Database, user: SessionUser, periodRaw: string, deptId: number, body: Obj): Promise<{ pct: number; total: number; floor: number | null }> {
  const period = parseMonth(periodRaw, 'period');
  const pct = body.pct;
  if (typeof pct !== 'number' || !Number.isFinite(pct) || pct < -100 || pct > 1000) throw bad('pct must be a % from -100 to 1000');
  const { tt } = await headState(db, period, deptId);
  const r = await kaHeadRecompute(db, user, period, deptId, pct, tt, true, 'cycle.head_uplift');
  return { pct, total: r.total, floor: r.floor };
}

/** Key Account Head: the TT months on offer, the ones in use, and the TT each KAM adds for them. */
export async function headTtInfo(db: D1Database, user: SessionUser, periodRaw: string, deptId: number, monthsRaw: string | undefined, pctRaw?: string): Promise<{
  available: string[]; months: string[]; picked: boolean; kams: { name: string; total: number }[]; unmatched: string[]; total: number | null; floor: number | null; tt: number | null;
}> {
  const period = parseMonth(periodRaw, 'period');
  await headContext(db, user, 'ka', period, deptId);
  const available = (await all<{ month: string }>(db, `SELECT month FROM data_months WHERE ws = 'ka' AND kind = 'ka_tt_sales' ORDER BY month`)).map((r) => r.month);
  const st = await headState(db, period, deptId);
  const { ttMonths } = await kaNotes(db, period);
  const months = monthsRaw !== undefined ? [...new Set(monthsRaw.split(',').filter(Boolean).map((m) => parseMonth(m, 'months')))].sort() : st.tt?.months ?? ttMonths;
  const t = await deptTt(db, period, deptId, months);
  // The target these months would give (null when the target cannot change any more).
  let prev: { total: number; floor: number | null; tt: number } | null = null;
  const pct = pctRaw !== undefined && pctRaw !== '' && Number.isFinite(Number(pctRaw)) ? Math.max(-100, Math.min(1000, Number(pctRaw))) : st.pct;
  try { prev = await kaHeadRecompute(db, user, period, deptId, pct, { months, byRoute: t.byRoute }, false, ''); } catch { prev = null; }
  return { available, months, picked: !!st.tt, kams: t.kams, unmatched: t.unmatched, total: prev?.total ?? null, floor: prev?.floor ?? null, tt: prev?.tt ?? null };
}

/** Key Account Head: picks the TT months (and the %); their average is added to the target (replacing the Admin's TT). */
export async function headTt(db: D1Database, user: SessionUser, periodRaw: string, deptId: number, body: Obj): Promise<{ total: number; floor: number | null; tt: number }> {
  const period = parseMonth(periodRaw, 'period');
  if (!Array.isArray(body.months) || body.months.length > 36) throw bad('months must list up to 36 months');
  const months = [...new Set(body.months.map((m) => parseMonth(m, 'months')))].sort();
  const st = await headState(db, period, deptId);
  let pct = st.pct;
  if (body.pct !== undefined) {
    if (typeof body.pct !== 'number' || !Number.isFinite(body.pct) || body.pct < -100 || body.pct > 1000) throw bad('pct must be a % from -100 to 1000');
    pct = body.pct;
  }
  const t = await deptTt(db, period, deptId, months);
  return kaHeadRecompute(db, user, period, deptId, pct, { months, byRoute: t.byRoute }, true, 'cycle.head_tt');
}

/** Head returns the target to Admin with a comment. */
export async function returnHead(db: D1Database, user: SessionUser, ws: Workspace, periodRaw: string, deptId: number, body: Obj): Promise<void> {
  const period = parseMonth(periodRaw, 'period');
  const comment = typeof body.comment === 'string' ? body.comment.trim().slice(0, 2000) : '';
  if (!comment) throw bad('a comment is required to return the target');
  const h = await headContext(db, user, ws, period, deptId);
  // The Head's distribution turn was opened on send: close it again so the admin can re-send.
  if (h.month_id) await resetDept(db, user.id, h.month_id, deptId);
  await writeBatch(db, [
    db.prepare(`UPDATE head_approvals SET status = 'returned', decided_at = ?, comment = ? WHERE period = ? AND dept_id = ? AND status = 'pending'`)
      .bind(new Date().toISOString(), comment, period, deptId),
    auditStatement(db, user.id, 'cycle.head_return', { monthId: h.month_id ?? undefined }, { ws, period, deptId, comment }),
    notifySql(db, ADMINS, [], 'head_returned',
      txt(`${user.name} returned the ${period} target: ${comment}`, `أعاد ${user.name} هدف ${period}: ${comment}`), `/admin/cycle/${ws}/${period}`),
  ], 'conflict');
}

/** Admin › Control: restart a whole channel back to draft (clears the month's work for the department). */
export async function restartHead(db: D1Database, actorId: number, ws: Workspace, periodRaw: string, deptId: number): Promise<void> {
  const period = parseMonth(periodRaw, 'period');
  await deptOfWs(db, ws, deptId);
  const m = await one<{ id: number }>(db, `SELECT id FROM months WHERE period = ?`, period);
  if (m) await resetDept(db, actorId, m.id, deptId);
  await writeBatch(db, [
    db.prepare(`UPDATE head_approvals SET status = 'draft', decided_at = NULL, comment = NULL WHERE period = ? AND dept_id = ?`).bind(period, deptId),
    auditStatement(db, actorId, 'cycle.head_restart', { monthId: m?.id }, { ws, period, deptId }),
    notifySql(db, `SELECT manager_user_id FROM nodes WHERE dept_id = ? AND parent_id IS NULL`, [deptId], 'channel_restarted',
      txt(`Admin restarted the ${period} target. It will be sent again.`, `أعاد المسؤول تشغيل هدف ${period}، وسيُرسل من جديد.`), null),
  ], 'conflict');
}

/** Targets waiting for the signed-in Head's approval (any workspace). */
export async function myApprovals(db: D1Database, userId: number): Promise<{ ws: Workspace; period: string; deptId: number; deptName: string; status: HeadStatus; sentTotal: number | null; sentByCategory: Record<string, number> | null; sentAt: string | null; deadline: string | null; comment: string | null; monthId: number | null; rootNodeId: number | null; rootStatus: string | null; headPct?: number | null; headTotal?: number | null; opsTotal?: number | null }[]> {
  const rows = await all<{ ws: Workspace; period: string; dept_id: number; dept_name: string; status: HeadStatus; sent_total: number | null; sent_json: string | null; sent_at: string | null; settings_json: string | null; comment: string | null; month_id: number | null; root_status: string | null; head_pct: number | null; head_total: number | null }>(db,
    `SELECT d.workspace AS ws, h.period, h.dept_id, d.name AS dept_name, h.status, h.sent_total, h.sent_json, h.sent_at, h.comment, h.head_pct, h.head_total,
            (SELECT settings_json FROM cycles c WHERE c.ws = d.workspace AND c.period = h.period) AS settings_json,
            (SELECT id FROM months m WHERE m.period = h.period) AS month_id,
            (SELECT mn.status FROM month_nodes mn JOIN months m ON m.id = mn.month_id WHERE m.period = h.period AND mn.node_id = r.id) AS root_status, r.id AS root_id
     FROM head_approvals h JOIN departments d ON d.id = h.dept_id
     JOIN nodes r ON r.dept_id = d.id AND r.parent_id IS NULL
     WHERE r.manager_user_id = ? AND h.status <> 'draft'
     ORDER BY h.period DESC, d.sort, d.code`, userId);
  const floors = new Map<string, number | null>();
  for (const r of rows) if (r.ws === 'ka') floors.set(`${r.period}:${r.dept_id}`, await kaOpsFloor(db, r.period, r.dept_id));
  return rows.map((r) => ({
    ...(r.ws === 'ka' ? { headPct: r.head_pct, headTotal: r.head_total, opsTotal: floors.get(`${r.period}:${r.dept_id}`) ?? null } : {}),
    ws: r.ws, period: r.period, deptId: r.dept_id, deptName: r.dept_name, status: r.status, sentTotal: r.sent_total,
    sentByCategory: parseJson<Record<string, number>>(r.sent_json), sentAt: r.sent_at,
    deadline: parseJson<CycleSettings>(r.settings_json)?.deadlines.head ?? null, comment: r.comment,
    monthId: r.month_id, rootNodeId: r.root_status ? (r as unknown as { root_id: number }).root_id : null, rootStatus: r.root_status,
  }));
}

// ---------- workflow progress and the Head's summary ----------

export type ProgressNode = {
  nodeId: number; deptId: number; parentId: number | null; name: string; userName: string | null;
  status: string; openedAt: string | null; submittedAt: string | null;
};

/** Every person's step of the month (Admin and the CD): the workflow screen. */
export async function getProgress(db: D1Database, user: SessionUser, ws: Workspace, periodRaw: string): Promise<{ monthId: number | null; deadline: string | null; nodes: ProgressNode[] }> {
  if (!isAdmin(user) && !isCd(user, ws)) throw forbidden();
  const period = parseMonth(periodRaw, 'period');
  const m = await one<{ id: number; deadline: string | null }>(db, `SELECT id, deadline FROM months WHERE period = ?`, period);
  if (!m) return { monthId: null, deadline: null, nodes: [] };
  const nodes = await all<ProgressNode>(db,
    `SELECT mn.node_id AS nodeId, mn.dept_id AS deptId, mn.parent_id AS parentId, mn.name, u.name AS userName,
            mn.status, mn.opened_at AS openedAt, mn.submitted_at AS submittedAt
     FROM month_nodes mn JOIN departments d ON d.id = mn.dept_id LEFT JOIN users u ON u.id = mn.manager_user_id
     WHERE mn.month_id = ? AND d.workspace = ? ORDER BY d.sort, mn.name`, m.id, ws);
  return { monthId: m.id, deadline: m.deadline, nodes };
}

/**
 * The target sent to a Head (route level, with the tree), for the Head's
 * summary by manager / supervisor and by pack. The Head, Admin and the CD.
 */
export async function headSummary(db: D1Database, user: SessionUser, ws: Workspace, periodRaw: string, deptId: number): Promise<{
  nodes: { id: number; parentId: number | null; name: string }[];
  leaves: { nodeId: number; routeCode: string; values: Record<string, number> }[];
}> {
  const period = parseMonth(periodRaw, 'period');
  await deptOfWs(db, ws, deptId);
  if (!isAdmin(user) && !isCd(user, ws)) {
    const root = await one<{ manager_user_id: number | null }>(db, `SELECT manager_user_id FROM nodes WHERE dept_id = ? AND parent_id IS NULL`, deptId);
    if (!root || root.manager_user_id !== user.id) throw forbidden();
  }
  const m = await one<{ id: number }>(db, `SELECT id FROM months WHERE period = ?`, period);
  if (!m) return { nodes: [], leaves: [] };
  const nodes = await all<{ id: number; parentId: number | null; name: string }>(db,
    `SELECT node_id AS id, parent_id AS parentId, name FROM month_nodes WHERE month_id = ? AND dept_id = ? ORDER BY name`, m.id, deptId);
  const leaves = await all<{ nodeId: number; routeCode: string; values_json: string }>(db,
    `SELECT node_id AS nodeId, route_code AS routeCode, values_json FROM month_leaves WHERE month_id = ? AND dept_id = ? ORDER BY route_code`, m.id, deptId);
  return {
    nodes,
    leaves: leaves.map((l) => ({ nodeId: l.nodeId, routeCode: l.routeCode, values: parseJson<Record<string, number>>(l.values_json) ?? {} })),
  };
}

/**
 * Admin › Target cycle: revert the target month to the beginning. The cycle
 * (settings, CD work, department target, calculation), the Heads' approvals,
 * the month's distribution of this workspace and the month's New Target upload
 * are cleared; the shared history (sales, AOP, previous targets) is kept.
 */
export async function revertCycle(db: D1Database, actorId: number, ws: Workspace, periodRaw: string): Promise<void> {
  const period = parseMonth(periodRaw, 'period');
  const depts = await all<{ id: number }>(db, `SELECT id FROM departments WHERE workspace = ?`, ws);
  const m = await one<{ id: number }>(db, `SELECT id FROM months WHERE period = ?`, period);
  if (m) {
    const inMonth = new Set((await all<{ dept_id: number }>(db, `SELECT dept_id FROM month_depts WHERE month_id = ?`, m.id)).map((r) => r.dept_id));
    for (const d of depts) if (inMonth.has(d.id)) await resetDept(db, actorId, m.id, d.id);
  }
  await writeBatch(db, [
    db.prepare(`DELETE FROM head_approvals WHERE period = ? AND dept_id IN (SELECT id FROM departments WHERE workspace = ?)`).bind(period, ws),
    db.prepare(`DELETE FROM cycles WHERE ws = ? AND period = ?`).bind(ws, period),
    db.prepare(`DELETE FROM data_months WHERE ws = ? AND kind = 'new_target' AND month = ?`).bind(ws, period),
    auditStatement(db, actorId, 'cycle.revert', { monthId: m?.id }, { ws, period }),
  ], 'conflict');
}

/**
 * Admin and the CD: each route's final target of the month (as the Heads, managers and supervisors set it so far),
 * route -> pack -> cases, with the threshold settings, to compare with what Admin sent (calc).
 */
export async function finalRoutes(db: D1Database, user: SessionUser, ws: Workspace, periodRaw: string): Promise<{
  final: Record<string, Record<string, number>>;
  /** Node -> each child's ('n:<node>' or 'l:<leaf>') target per pack when that node's turn opened: what its manager handed down. */
  base: Record<string, Record<string, Record<string, number>>>;
  rules: Awaited<ReturnType<typeof getRules>>;
}> {
  if (!isAdmin(user) && !isCd(user, ws)) throw forbidden();
  const period = parseMonth(periodRaw, 'period');
  const final: Record<string, Record<string, number>> = {};
  const base: Record<string, Record<string, Record<string, number>>> = {};
  const m = await one<{ id: number }>(db, `SELECT id FROM months WHERE period = ?`, period);
  if (m) {
    for (const r of await all<{ node_id: number; baseline_json: string }>(db, `SELECT node_id, baseline_json FROM month_nodes WHERE month_id = ? AND baseline_json IS NOT NULL`, m.id)) {
      try { base[String(r.node_id)] = JSON.parse(r.baseline_json) as Record<string, Record<string, number>>; } catch { /* left out */ }
    }
    for (const r of await all<{ route_code: string; values_json: string }>(db, `SELECT route_code, values_json FROM month_leaves WHERE month_id = ?`, m.id)) {
      try {
        const g = JSON.parse(r.values_json) as Record<string, number>;
        const t = (final[r.route_code] ??= {});
        for (const [p, v] of Object.entries(g)) if (typeof v === 'number') t[p] = (t[p] ?? 0) + v;
      } catch { /* a broken row is left out */ }
    }
  }
  return { final, base, rules: await getRules(db) };
}

// ---------- Admin: add cases to a department already with its team ----------

/** `extra` cases of each leaf, shared over `weights` by largest remainder (whole cases). */
export function shareCases(extra: number, weights: number[]): number[] {
  const n = weights.length;
  if (!n || !extra) return weights.map(() => 0);
  let w = weights.map((x) => Math.max(0, x));
  let sum = w.reduce((a, b) => a + b, 0);
  if (sum <= 0) { w = weights.map(() => 1); sum = n; }
  const raw = w.map((x) => (extra * x) / sum);
  const out = raw.map(Math.floor);
  let left = extra - out.reduce((a, b) => a + b, 0);
  const order = raw.map((x, i) => [x - Math.floor(x), w[i]!, i] as const).sort((a, b) => b[0] - a[0] || b[1] - a[1] || a[2] - b[2]);
  for (let k = 0; left > 0; k = (k + 1) % n, left--) out[order[k]!.at(2) as number]! += 1;
  return out;
}

/**
 * Adds cases per pack to a department that was already sent (its team keeps working): each pack's cases
 * are shared over the department's routes by their current target of that pack (else their total target),
 * and every split on the way gets them as handed down (baseline, draft, split and category totals), so no
 * one's work is lost and the added cases are not counted as moves. Admin's calculation, the department
 * target and what was sent to the Head grow by the same cases.
 */
/** The department's current target per pack (the sum of its routes this month), for the Admin's Change cases panel. */
export async function deptPackCases(db: D1Database, ws: Workspace, periodRaw: string, deptId: number): Promise<{ packs: Record<string, number> }> {
  const period = parseMonth(periodRaw, 'period');
  await requireCycle(db, ws, period);
  const rows = await all<{ p: string; v: number }>(db,
    `SELECT j.key AS p, sum(j.value) AS v FROM months m JOIN month_leaves l ON l.month_id = m.id, json_each(l.values_json) j
     WHERE m.period = ? AND l.dept_id = ? GROUP BY j.key`, period, deptId);
  return { packs: Object.fromEntries(rows.map((r) => [r.p, Math.round(r.v)])) };
}

export async function addCases(db: D1Database, actorId: number, ws: Workspace, periodRaw: string, deptId: number, body: Obj): Promise<{ added: number; routes: number }> {
  const period = parseMonth(periodRaw, 'period');
  const c = await requireCycle(db, ws, period);
  const raw = body.add;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw bad('add must be an object of pack to cases');
  const m = await one<{ id: number; packs_json: string }>(db, `SELECT id, packs_json FROM months WHERE period = ?`, period);
  const md = m ? await one<{ state: string }>(db, `SELECT state FROM month_depts WHERE month_id = ? AND dept_id = ?`, m.id, deptId) : null;
  if (!m || !md || md.state === 'loading') throw conflict('this department has not been sent to its Head yet: change its target in the Calculator');
  const packs = parseJson<{ code: string; grp: string }[]>(m.packs_json) ?? [];
  const grpOf = new Map(packs.map((p) => [p.code, p.grp]));
  const add: Record<string, number> = {};
  for (const [p, v] of Object.entries(raw as Obj)) {
    if (v === null || v === '' || v === 0) continue;
    if (!grpOf.has(p)) throw bad(`pack ${p} is not in this month's packs`);
    if (typeof v !== 'number' || !Number.isInteger(v) || Math.abs(v) > 10_000_000) throw bad(`cases of ${p} must be a whole number (minus takes cases away)`);
    add[p] = v;
  }
  if (!Object.keys(add).length) throw bad('change the cases of at least one pack');

  type L = { leaf_id: number; node_id: number; route_code: string; values_json: string };
  type N = { node_id: number; parent_id: number | null; version: number; baseline_json: string | null; draft_json: string | null; split_json: string | null; cats_json: string | null; manager_user_id: number | null };
  const leaves = await all<L>(db, `SELECT leaf_id, node_id, route_code, values_json FROM month_leaves WHERE month_id = ? AND dept_id = ? ORDER BY leaf_id`, m.id, deptId);
  if (!leaves.length) throw conflict('this department has no routes this month');
  const nodes = await all<N>(db, `SELECT node_id, parent_id, version, baseline_json, draft_json, split_json, cats_json, manager_user_id FROM month_nodes WHERE month_id = ? AND dept_id = ? ORDER BY node_id`, m.id, deptId);
  const vals = leaves.map((l) => parseJson<Record<string, number>>(l.values_json) ?? {});
  const totals = vals.map((g) => Object.values(g).reduce((a, b) => a + (b || 0), 0));

  // Cases added (or, when minus, taken away) per leaf and pack. Taking away goes by each route's current
  // cases of the pack, so no route goes below zero.
  const leafAdd = leaves.map(() => ({} as Record<string, number>));
  for (const [p, n] of Object.entries(add)) {
    const byPack = vals.map((g) => Math.max(0, g[p] ?? 0));
    if (n < 0) {
      const have = byPack.reduce((a, b) => a + b, 0);
      if (-n > have) throw bad(`${p}: this department has ${have} cases, so at most ${have} can be taken away`);
      shareCases(-n, byPack).forEach((x, i) => { if (x) leafAdd[i]![p] = -x; });
      continue;
    }
    const share = shareCases(n, byPack.some((x) => x > 0) ? byPack : totals);
    share.forEach((x, i) => { if (x) leafAdd[i]![p] = x; });
  }
  // Per node: the cases added under it (its subtree).
  const parentOf = new Map(nodes.map((n) => [n.node_id, n.parent_id]));
  const nodeAdd = new Map<number, Record<string, number>>();
  const plus = (to: Record<string, number>, g: Record<string, number>) => { for (const [p, v] of Object.entries(g)) to[p] = (to[p] ?? 0) + v; };
  leaves.forEach((l, i) => {
    for (let id: number | null | undefined = l.node_id, guardN = 0; id !== null && id !== undefined && guardN < 64; id = parentOf.get(id), guardN++) {
      const t = nodeAdd.get(id) ?? {};
      plus(t, leafAdd[i]!);
      nodeAdd.set(id, t);
    }
  });
  const addOfKey = (k: string): Record<string, number> | undefined => {
    const id = Number(k.slice(2));
    if (k.startsWith('n:')) return nodeAdd.get(id);
    const i = leaves.findIndex((l) => l.leaf_id === id);
    return i >= 0 ? leafAdd[i] : undefined;
  };
  const growGrids = (json: string | null): string | null => {
    const o = parseJson<Record<string, Record<string, number>>>(json);
    if (!o) return json;
    for (const [k, g] of Object.entries(o)) {
      const a = addOfKey(k);
      if (!a || !g || typeof g !== 'object') continue;
      plus(g, a);
      for (const p of Object.keys(a)) if ((g[p] ?? 0) < 0) g[p] = 0;
    }
    return JSON.stringify(o);
  };
  const growCats = (json: string | null): string | null => {
    const o = parseJson<Record<string, Record<string, number>>>(json);
    if (!o) return json;
    for (const [k, g] of Object.entries(o)) {
      const a = addOfKey(k);
      if (!a || !g || typeof g !== 'object') continue;
      for (const [p, v] of Object.entries(a)) { const cat = grpOf.get(p) ?? 'LRB-Others'; if (typeof g[cat] === 'number') g[cat] = Math.max(0, g[cat] + v); }
    }
    return JSON.stringify(o);
  };
  const nodeRows = nodes.map((n) => ({ id: n.node_id, v: n.version, b: growGrids(n.baseline_json), d: growGrids(n.draft_json), s: growGrids(n.split_json), c: growCats(n.cats_json) }));
  const leafRows = leaves.map((l, i) => {
    const g = { ...vals[i]! };
    plus(g, leafAdd[i]!);
    return { id: l.leaf_id, j: JSON.stringify(g) };
  }).filter((_r, i) => Object.keys(leafAdd[i]!).length);

  // Admin's calculation, the department target and what was sent grow by the same cases.
  const calc = parseJson<Record<string, Record<string, Record<string, number>>>>((await one<{ j: string | null }>(db, `SELECT calc_json AS j FROM cycles WHERE ws = ? AND period = ?`, ws, period))?.j ?? null) ?? {};
  const d = String(deptId);
  const routes = (calc[d] ??= {});
  leaves.forEach((l, i) => { if (Object.keys(leafAdd[i]!).length) plus((routes[l.route_code] ??= {}), leafAdd[i]!); });
  const dept = parseJson<Record<string, Record<string, number>>>(c.dept_json) ?? {};
  plus((dept[d] ??= {}), add);
  const total = Object.values(add).reduce((a, b) => a + b, 0);
  const byCat: Record<string, number> = {};
  for (const [p, v] of Object.entries(add)) { const k = grpOf.get(p) ?? 'LRB-Others'; byCat[k] = (byCat[k] ?? 0) + v; }

  // The CD's work (company New Target, split by channel) follows the department target: the Admin's check and
  // the approval template count the added cases.
  const cdW = parseJson<CdWork>(c.cd_json);
  const cdJson = cdW ? JSON.stringify(cdFollowDept(cdW, dept)) : c.cd_json;

  // The uploaded New Target by pack and department (Admin's file table) grows too: each pack's cases over the
  // department's channels by each channel's target of the pack (else its total, else the first channel).
  let ntStmt: D1PreparedStatement | null = null;
  const ntRow = await one<{ values_json: string }>(db, `SELECT values_json FROM data_months WHERE ws = ? AND kind = 'new_target' AND month = ?`, ws, period);
  const nt = parseJson<{ byPack?: Record<string, number>; byChannel?: Record<string, Record<string, number>> }>(ntRow?.values_json ?? null);
  const chans = (await all<{ channel: string }>(db, `SELECT channel FROM dept_channels WHERE dept_id = ? ORDER BY sort, channel`, deptId)).map((r) => r.channel);
  if (nt?.byChannel && chans.length) {
    const keyIn = (g: Record<string, number>, p: string) => Object.keys(g).find((k) => packKey(k) === packKey(p)) ?? p;
    const chanKey = (ch: string) => Object.keys(nt.byChannel!).find((k) => k.trim().toLowerCase() === ch.trim().toLowerCase()) ?? ch;
    const keys = chans.map(chanKey);
    for (const [p, n] of Object.entries(add)) {
      const grids = keys.map((k) => (nt.byChannel![k] ??= {}));
      const byPack = grids.map((g) => g[keyIn(g, p)] ?? 0);
      const tots = grids.map((g) => Object.values(g).reduce((a, b) => a + (b || 0), 0));
      const share = n < 0
        ? shareCases(Math.min(-n, byPack.reduce((a, b) => a + Math.max(0, b), 0)), byPack).map((x) => -x)
        : shareCases(n, byPack.some((x) => x > 0) ? byPack : tots.some((x) => x > 0) ? tots : grids.map((_g, i) => (i === 0 ? 1 : 0)));
      grids.forEach((g, i) => { if (share[i]) { const k = keyIn(g, p); g[k] = Math.max(0, (g[k] ?? 0) + share[i]!); } });
      if (nt.byPack) { const k = keyIn(nt.byPack, p); nt.byPack[k] = Math.max(0, (nt.byPack[k] ?? 0) + n); }
    }
    ntStmt = db.prepare(`UPDATE data_months SET values_json = ? WHERE ws = ? AND kind = 'new_target' AND month = ?`).bind(JSON.stringify(nt), ws, period);
  }

  // One transaction: it stops (integer overflow) unless the cycle and every node are as read.
  const fingerprint = nodes.map((n) => `${n.node_id}:${n.version}`).join(',');
  const stmts: D1PreparedStatement[] = [
    db.prepare(
      `SELECT CASE WHEN (SELECT version FROM cycles WHERE ws = ? AND period = ?) = ?
                    AND coalesce((SELECT group_concat(x, ',') FROM (SELECT node_id || ':' || version AS x FROM month_nodes WHERE month_id = ? AND dept_id = ? ORDER BY node_id)), '') = ?
               THEN 1 ELSE abs(-9223372036854775807 - 1) END`,
    ).bind(ws, period, c.version, m.id, deptId, fingerprint),
    updateCycle(db, ws, period, c.version, `calc_json = ?, dept_json = ?, cd_json = ?`, [JSON.stringify(calc), JSON.stringify(dept), cdJson]),
    db.prepare(
      `WITH j(id, v) AS MATERIALIZED (SELECT json_extract(value, '$.id'), json_extract(value, '$.j') FROM json_each(?))
       UPDATE month_leaves SET values_json = j.v FROM j WHERE month_leaves.month_id = ? AND month_leaves.leaf_id = j.id`,
    ).bind(JSON.stringify(leafRows), m.id),
    db.prepare(
      `WITH j(id, v, b, d, s, c) AS MATERIALIZED (SELECT json_extract(value, '$.id'), json_extract(value, '$.v'), json_extract(value, '$.b'), json_extract(value, '$.d'), json_extract(value, '$.s'), json_extract(value, '$.c') FROM json_each(?))
       UPDATE month_nodes SET baseline_json = j.b, draft_json = j.d, split_json = j.s, cats_json = j.c, version = month_nodes.version + 1
       FROM j WHERE month_nodes.month_id = ? AND month_nodes.node_id = j.id AND month_nodes.version = j.v`,
    ).bind(JSON.stringify(nodeRows), m.id),
    db.prepare(
      `UPDATE head_approvals SET sent_total = coalesce(sent_total, 0) + ?,
              sent_json = (SELECT json_group_object(k, v) FROM (
                SELECT key AS k, value + coalesce((SELECT value FROM json_each(?) a WHERE a.key = o.key), 0) AS v FROM json_each(coalesce(head_approvals.sent_json, '{}')) o
                UNION ALL SELECT key, value FROM json_each(?) a WHERE a.key NOT IN (SELECT key FROM json_each(coalesce(head_approvals.sent_json, '{}')))))
       WHERE period = ? AND dept_id = ?`,
    ).bind(total, JSON.stringify(byCat), JSON.stringify(byCat), period, deptId),
    ...(ntStmt ? [ntStmt] : []),
    auditStatement(db, actorId, 'cycle.add_cases', {}, { ws, period, deptId, add }),
    notifySql(db, `SELECT manager_user_id FROM month_nodes WHERE month_id = ? AND dept_id = ? AND manager_user_id IS NOT NULL`, [m.id, deptId], 'head_sent',
      total >= 0
        ? txt(`Admin added ${total} cases to the ${period} target of your team: they are in your table now.`, `أضاف المسؤول ${total} كرتونة إلى هدف ${period} لفريقك: هي في جدولك الآن.`)
        : txt(`Admin took ${-total} cases away from the ${period} target of your team: your table shows the new target.`, `خفّض المسؤول ${-total} كرتونة من هدف ${period} لفريقك: جدولك يعرض الهدف الجديد.`), '/'),
  ];
  try {
    await db.batch(stmts);
  } catch (e) {
    if (String((e as Error)?.message ?? e).includes('overflow')) throw new ApiError(409, { error: 'stale', detail: 'the target changed while adding: try again' });
    throw e;
  }
  return { added: total, routes: leafRows.length };
}
