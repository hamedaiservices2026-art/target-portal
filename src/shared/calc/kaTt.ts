// Key Accounts: the TT department's sales for each KAM. The average of the
// months picked is added to the Key Account target (it is not taken from TT):
// each KAM's average is shared to the KAEs under the KAM by their Key Account
// sales of the pack (else their total sales, else equally).
type Grid = Record<string, number>;
/** The parts of the hierarchy this needs (the web's Org and the worker's tree both fit). */
export type KaOrg = {
  nodes: { id: number; deptId: number; parentId: number | null; name: string; managerName: string | null; managerEmpId?: string | null }[];
  leaves: { deptId: number; nodeId: number; routeCode: string }[];
};
/** TT sales for Key Accounts, one month: per KAM (key = KAM ID, else the KAM name squashed), the KAM's name and cases by pack. */
export type KamTtMonth = { byKam: Record<string, { id: string | null; name: string; packs: Record<string, number> }> };
export const kamKey = (id: string | null | undefined, name: string | null | undefined): string => (id && String(id).trim() ? `id:${String(id).trim()}` : `n:${squash(name)}`);

const squash = (s: unknown) => String(s ?? '').toLowerCase().replace(/[\s_\-./]+/g, '');

export type KamNode = { nodeId: number; deptId: number; name: string; managerName: string | null; empId: string | null; routes: string[] };

/** The KAMs: the node right under the MDM (depth 1) above each KAE, with the KAE routes under it. */
export function kamNodes(org: KaOrg): KamNode[] {
  const byId = new Map(org.nodes.map((n) => [n.id, n]));
  const depthOf = (id: number) => { let d = 0; for (let p = byId.get(id)?.parentId ?? null; p !== null; p = byId.get(p)?.parentId ?? null) d++; return d; };
  const out = new Map<number, KamNode>();
  for (const leaf of org.leaves) {
    let n = byId.get(leaf.nodeId);
    while (n && n.parentId !== null && depthOf(n.id) > 1) n = byId.get(n.parentId);
    if (!n) continue;
    const k = out.get(n.id) ?? { nodeId: n.id, deptId: n.deptId, name: n.name, managerName: n.managerName, empId: n.managerEmpId ?? null, routes: [] };
    k.routes.push(leaf.routeCode);
    out.set(n.id, k);
  }
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** The KAM a file's KAM ID / name is: the KAM's employee ID first, else the KAM's name (the node's or the manager's). */
export function matchKam(kams: KamNode[], id: string | null, name: string): KamNode | null {
  if (id) { const k = kams.find((x) => x.empId && x.empId.trim() === id.trim()); if (k) return k; }
  const s = squash(name);
  if (!s) return null;
  return kams.find((x) => squash(x.name) === s || squash(x.managerName) === s) ?? null;
}

/** Shares n over the weights, whole cases, keeping the total. */
function shareOut(n: number, keys: string[], w: number[]): Record<string, number> {
  const sum = w.reduce((a, b) => a + b, 0);
  const out: Record<string, number> = {};
  let left = Math.round(n);
  keys.forEach((k, i) => {
    const v = i === keys.length - 1 ? left : Math.round((Math.round(n) * w[i]!) / sum);
    left -= v;
    out[k] = v;
  });
  return out;
}

export type KamTt = { nodeId: number | null; name: string; id: string | null; avg: Grid };
export type TtResult = { byRoute: Record<string, Grid>; kams: KamTt[]; unmatched: KamTt[] };

/**
 * The TT average of the months picked for each KAM (a month without the KAM counts as 0),
 * shared to the KAM's KAEs by their sales (`salesOf(route)`: the Key Account average sales by pack).
 */
export function ttAddByRoute(org: KaOrg, tt: Record<string, KamTtMonth>, months: string[], salesOf: (route: string) => Grid): TtResult {
  const res: TtResult = { byRoute: {}, kams: [], unmatched: [] };
  if (!months.length) return res;
  const kams = kamNodes(org);
  const sum = new Map<string, KamTt>();
  for (const m of months) for (const e of Object.values(tt[m]?.byKam ?? {})) {
    const node = matchKam(kams, e.id, e.name);
    const key = node ? `n${node.nodeId}` : kamKey(e.id, e.name);
    const x = sum.get(key) ?? { nodeId: node?.nodeId ?? null, name: node?.name ?? e.name, id: e.id, avg: {} };
    for (const [p, n] of Object.entries(e.packs)) x.avg[p] = (x.avg[p] ?? 0) + n / months.length;
    sum.set(key, x);
  }
  for (const x of sum.values()) {
    if (x.nodeId === null) { res.unmatched.push(x); continue; }
    res.kams.push(x);
    const routes = kams.find((k) => k.nodeId === x.nodeId)!.routes;
    const sales = routes.map(salesOf);
    const tot = sales.map((g) => Object.values(g).reduce((a, b) => a + b, 0));
    for (const [p, n] of Object.entries(x.avg)) {
      if (Math.round(n) === 0) continue;
      let w = sales.map((g) => Math.max(0, g[p] ?? 0));
      if (!w.some((v) => v > 0)) w = tot.map((v) => Math.max(0, v));
      if (!w.some((v) => v > 0)) w = routes.map(() => 1);
      for (const [r, v] of Object.entries(shareOut(n, routes, w))) if (v) (res.byRoute[r] ??= {})[p] = ((res.byRoute[r] ??= {})[p] ?? 0) + v;
    }
  }
  return res;
}
