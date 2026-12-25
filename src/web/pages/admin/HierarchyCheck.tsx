// Admin › Settings › Hierarchy check: every Head, Manager and Supervisor (KAM and
// KAE on Key Account) next to the account linked to them, its employee ID and
// status, with what does not match flagged; plus the accounts linked to nobody.
import { useMemo, useState } from 'preact/hooks';
import type { AccountDto } from '../../../worker/services/accounts';
import type { PersonDto } from '../../../worker/services/hierarchySync';
import { LoadError, PageHead, useResource } from '../../components/AdminBits';
import { writeXlsx } from '../../excel';
import { fmtNum, t, useLang } from '../../i18n';
import { tc } from '../../cycle/i18n';
import { BAD, checkHierarchy, norm, type CheckRow, type Issue } from '../../cycle/hierarchyCheck';
import { TableWrap } from '../../components/TableWrap';

const ISSUE_TEXT: Record<Issue, Parameters<typeof tc>[0]> = {
  noAccount: 'hcNoAccount', disabled: 'hcDisabled', locked: 'hcLocked', pending: 'hcPending',
  nameDiff: 'hcNameDiff', noEmpId: 'hcNoEmpId', noRoutes: 'hcNoRoutes', shared: 'hcShared',
};

function posText(p: PersonDto): string {
  const ka = p.ws === 'ka';
  if (p.position === 'cd') return tc('ppCd');
  if (p.position === 'head') return ka ? tc('urKaHead') : tc('ppHead');
  if (p.position === 'manager') return ka ? 'KAM' : tc('ppManager');
  return ka ? 'KAE' : tc('ppSupervisor');
}

export function HierarchyCheck() {
  useLang();
  const people = useResource<{ people: PersonDto[] }>('/api/admin/people');
  const accts = useResource<{ accounts: AccountDto[]; missing: number }>('/api/admin/accounts');
  const [only, setOnly] = useState(true);
  const [dept, setDept] = useState('');
  const [q, setQ] = useState('');
  const res = useMemo(() => (people.data && accts.data ? checkHierarchy(people.data.people, accts.data.accounts) : null), [people.data, accts.data]);
  const err = people.error ?? accts.error;
  const reload = () => { people.reload(); accts.reload(); };
  const depts = res ? [...new Set(res.rows.map((r) => r.p.dept ?? '—'))].sort() : [];
  const shown = (res?.rows ?? []).filter((r) => (!only || r.issues.length > 0) && (!dept || (r.p.dept ?? '—') === dept)
    && (!q || norm(`${r.p.name} ${r.a?.username ?? ''} ${r.a?.employeeId ?? ''} ${r.p.parent ?? ''}`).includes(norm(q))));
  const count = (f: (r: CheckRow) => boolean) => (res?.rows ?? []).filter(f).length;
  const issueText = (r: CheckRow) => r.issues.map((i) => tc(ISSUE_TEXT[i], { n: r.shared })).join(' · ');

  function download() {
    if (!res) return;
    void writeXlsx('hierarchy_check.xlsx',
      [tc('ppPosition'), tc('department'), tc('ppName'), tc('hcReportsTo'), tc('hcRoutes'), t('username'), tc('hcAccountName'), tc('urEmpId'), tc('status'), tc('hcResult')],
      res.rows.map((r) => [posText(r.p), r.p.dept ?? '', r.p.name, r.p.parent ?? '', r.p.routes, r.a?.username ?? '', r.a?.name ?? '', r.a?.employeeId ?? '',
        r.kaHead && !r.a ? tc('hcKaHead') : r.a ? r.a.status : '', r.issues.length ? issueText(r) : tc('hcOk')]));
  }

  return (
    <section data-testid="hierarchy-check">
      <PageHead title={t('navHierarchyCheck')} intro={tc('hcIntro')} />
      {err && <LoadError message={err} onRetry={reload} />}
      {!err && !res && <p class="muted">{tc('loading')}</p>}
      {res && (
        <>
          <div class="summary">
            <div class="card"><div class="k">{tc('hcPeople')}</div><div class="v">{fmtNum(res.rows.length)}</div></div>
            <div class="card"><div class="k">{tc('hcAllOk')}</div><div class="v" data-testid="hc-ok">{fmtNum(count((r) => r.issues.length === 0))}</div></div>
            <div class="card"><div class="k">{tc('hcMustFix')}</div><div class="v" data-testid="hc-bad">{fmtNum(count((r) => r.issues.some((i) => BAD.includes(i))))}</div></div>
            <div class="card"><div class="k">{tc('hcToCheck')}</div><div class="v" data-testid="hc-warn">{fmtNum(count((r) => r.issues.length > 0 && !r.issues.some((i) => BAD.includes(i))))}</div></div>
            <div class="card"><div class="k">{tc('hcOrphans')}</div><div class="v" data-testid="hc-orphans">{fmtNum(res.orphans.length)}</div></div>
          </div>
          {res.noCd && <div class="alert">{tc('hcNoCd')}</div>}
          <p class="muted small">{tc('hcHowTo')} <a href="/admin/users">{t('navUsers')}</a> · <a href="/admin/hierarchy">{t('navHierarchy')}</a></p>
          <div class="toolbar">
            <label><input type="checkbox" checked={only} data-testid="hc-only" onChange={(e) => setOnly(e.currentTarget.checked)} /> {tc('hcOnlyProblems')}</label>
            <select value={dept} aria-label={tc('department')} data-testid="hc-dept" onChange={(e) => setDept(e.currentTarget.value)}>
              <option value="">{tc('hcAllDepts')}</option>
              {depts.map((d) => <option key={d} value={d}>{d}</option>)}
            </select>
            <input type="search" placeholder={tc('urSearch')} aria-label={tc('urSearch')} value={q} onInput={(e) => setQ(e.currentTarget.value)} style={{ flex: 1, maxWidth: '320px' }} />
            <button type="button" class="btn" data-testid="hc-download" onClick={download}>{tc('hcDownload')}</button>
          </div>
          <TableWrap style={{ maxHeight: '620px' }}><table class="ad-table hc-table" data-testid="hc-table">
            <thead><tr>
              <th>{tc('ppPosition')}</th><th>{tc('department')}</th><th>{tc('ppName')}</th><th>{tc('hcReportsTo')}</th><th class="num">{tc('hcRoutes')}</th>
              <th>{t('username')}</th><th>{tc('urEmpId')}</th><th>{tc('hcResult')}</th>
            </tr></thead>
            <tbody>
              {shown.length === 0 && <tr><td colSpan={8} class="muted">{only ? tc('hcNothing') : '—'}</td></tr>}
              {shown.map((r) => {
                const bad = r.issues.some((i) => BAD.includes(i));
                return (
                  <tr key={r.p.nodeId} class={bad ? 'bad' : ''} data-testid="hc-row">
                    <td>{posText(r.p)}</td>
                    <td>{r.p.dept ?? '—'}</td>
                    <td><bdi>{r.p.name}</bdi></td>
                    <td><bdi>{r.p.parent ?? '—'}</bdi></td>
                    <td class="num">{fmtNum(r.p.routes)}</td>
                    <td>{r.a ? <><code>{r.a.username}</code>{norm(r.a.name) !== norm(r.p.name) && <div class="muted small"><bdi>{r.a.name}</bdi></div>}</> : <span class="muted">{r.kaHead ? tc('hcKaHead') : '—'}</span>}</td>
                    <td>{r.a?.employeeId ? <code>{r.a.employeeId}</code> : <span class="muted">—</span>}</td>
                    <td data-testid="hc-result">{r.issues.length === 0
                      ? <span class="status ok">{tc('hcOk')}</span>
                      : <span class={`status ${bad ? 'bad' : 'warn'}`}>{issueText(r)}</span>}</td>
                  </tr>
                );
              })}
            </tbody>
          </table></TableWrap>
          {res.orphans.length > 0 && (
            <>
              <h2 class="cy-step-title">{tc('hcOrphansTitle')}</h2>
              <p class="muted small">{tc('hcOrphansHelp')}</p>
              <TableWrap><table class="ad-table hc-table" data-testid="hc-orphan-table">
                <thead><tr><th>{tc('ppName')}</th><th>{t('username')}</th><th>{tc('urEmpId')}</th></tr></thead>
                <tbody>{res.orphans.map((a) => <tr key={a.id}><td><bdi>{a.name}</bdi></td><td><code>{a.username}</code></td><td>{a.employeeId ?? '—'}</td></tr>)}</tbody>
              </table></TableWrap>
            </>
          )}
        </>
      )}
    </section>
  );
}
