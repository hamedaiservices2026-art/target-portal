// The Hierarchy check (Admin › Hierarchy check): each person of the hierarchy against the account linked to them.
import type { AccountDto } from '../../worker/services/accounts';
import type { PersonDto } from '../../worker/services/hierarchySync';

export type Issue = 'noAccount' | 'disabled' | 'locked' | 'pending' | 'nameDiff' | 'noEmpId' | 'noRoutes' | 'shared';
/** The issues that must be fixed (the others are worth a look). */
export const BAD: Issue[] = ['noAccount', 'disabled', 'locked'];
export const norm = (s: string) => s.trim().replace(/\s+/g, ' ').toLowerCase();

export type CheckRow = { p: PersonDto; a: AccountDto | null; issues: Issue[]; kaHead: boolean; shared: number };

/** The checks, per person of the hierarchy. */
export function checkHierarchy(people: PersonDto[], accounts: AccountDto[]): { rows: CheckRow[]; orphans: AccountDto[]; noCd: boolean } {
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const links = new Map<number, number>();
  for (const p of people) if (p.userId !== null && p.position !== 'cd') links.set(p.userId, (links.get(p.userId) ?? 0) + 1);
  const rows = people.filter((p) => p.position !== 'cd').map((p): CheckRow => {
    const a = p.userId === null ? null : byId.get(p.userId) ?? null;
    // The top of a Key Account department has no account of its own: it is the Operation Head of Department.
    const kaHead = p.position === 'head' && p.ws === 'ka';
    const issues: Issue[] = [];
    if (!a) { if (!kaHead) issues.push('noAccount'); }
    else {
      if (a.status === 'disabled') issues.push('disabled');
      if (a.status === 'locked') issues.push('locked');
      if (a.status === 'pending') issues.push('pending');
      if (norm(a.name) !== norm(p.name)) issues.push('nameDiff');
      if (!a.employeeId) issues.push('noEmpId');
    }
    if (p.routes === 0) issues.push('noRoutes');
    const shared = p.userId === null ? 0 : links.get(p.userId) ?? 0;
    if (shared > 1) issues.push('shared');
    return { p, a, issues, kaHead, shared };
  });
  const orphans = accounts.filter((a) => a.status === 'norole');
  return { rows, orphans, noCd: !people.some((p) => p.position === 'cd') };
}

