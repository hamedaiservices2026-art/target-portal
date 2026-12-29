// Admin › Cycle setup: distribution rules (caps per level, rules 2 and 3,
// per-person exceptions), each Head's workspace and channels, and who is the
// Commercial Director of each workspace.
import { useEffect, useState } from 'preact/hooks';
import type { Workspace } from '../../../worker/auth';
import type { OrgDto, SetupChange } from '../../../worker/services/cycleData';
import type { DepartmentDto, UserDto } from '../../../worker/services/masters';
import type { RulesSettings } from '../../../worker/services/rulesSettings';
import { api, ApiError } from '../../api';
import { ConfirmButton, errText, PageHead, useResource } from '../../components/AdminBits';
import { fmtDateTime, fmtPeriod } from '../../format';
import { fmtNum, useLang } from '../../i18n';
import { tc } from '../../cycle/i18n';
import { useAsync } from '../../cycle/load';
import { Section, WS_LABEL } from '../../cycle/ui';
import { SalesAttrForm } from './SalesAttr';
import { Oz8RatesForm } from './Oz8Rates';
import { TableWrap } from '../../components/TableWrap';

function Saver({ busy, err, msg }: { busy: boolean; err: string | null; msg: string | null }) {
  return (
    <>
      {busy && <span class="muted small">{tc('saving')}</span>}
      {msg && <div class="banner ok" role="status">{msg}</div>}
      {err && <div class="alert" role="alert">{err}</div>}
    </>
  );
}

function RulesForm() {
  useLang();
  const res = useResource<RulesSettings>('/api/admin/rules');
  // Heads, managers and supervisors (both workspaces) to pick a cap exception from.
  const people = useAsync(async () => {
    const orgs = await Promise.all([api<OrgDto>('GET', '/api/data/ops/org'), api<OrgDto>('GET', '/api/data/ka/org')]);
    const out: { name: string; role: 'head' | 'manager' | 'supervisor'; dept: string }[] = [];
    for (const o of orgs) {
      const dept = new Map(o.depts.map((d) => [d.id, d.name]));
      const byId = new Map(o.nodes.map((n) => [n.id, n]));
      for (const n of o.nodes) {
        const parent = n.parentId === null ? undefined : byId.get(n.parentId);
        const role = n.parentId === null ? 'head' : parent && parent.parentId === null ? 'manager' : 'supervisor';
        if (!out.some((x) => x.role === role && x.name.toLowerCase() === n.name.toLowerCase() && x.dept === (dept.get(n.deptId) ?? ''))) out.push({ name: n.name, role, dept: dept.get(n.deptId) ?? '' });
      }
    }
    return out;
  }, []);
  const [r, setR] = useState<RulesSettings | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  useEffect(() => { if (res.data) setR(res.data); }, [res.data]);
  if (res.error) return <div class="alert">{res.error}</div>;
  if (!r) return <p class="muted">{tc('loading')}</p>;
  async function save() {
    setBusy(true);
    setErr(null);
    setMsg(null);
    try {
      setR(await api<RulesSettings>('PUT', '/api/admin/rules', { ...r, exceptions: r!.exceptions.filter((e) => e.name.trim()) }));
      setMsg(tc('saved'));
    } catch (x) {
      setErr(errText(x));
    } finally {
      setBusy(false);
    }
  }
  const cap = (k: 'head' | 'manager' | 'supervisor' | 'kam', label: string) => (
    <label class="field"><span>{label}</span>
      <input type="number" min={0} max={100} step="0.5" value={r.caps[k] ?? r.caps.manager} onInput={(e) => setR({ ...r, caps: { ...r.caps, [k]: Number(e.currentTarget.value) } })} /></label>
  );
  const mins = r.minCases ?? { head: 0, manager: 0, supervisor: 0, kam: 0 };
  const min = (k: 'head' | 'manager' | 'supervisor' | 'kam', label: string) => (
    <label class="field"><span>{label}</span>
      <input type="number" min={0} step="1" data-testid={`min-${k}`} placeholder="0" value={mins[k] || ''}
        onInput={(e) => { const v = Math.max(0, Math.round(Number(e.currentTarget.value) || 0)); setR({ ...r, minCases: { ...mins, [k]: v } }); }} /></label>
  );
  return (
    <Section title={tc('rulesTitle')}>
      <p class="muted small">{tc('rulesHelp')}</p>
      <label class="cy-capon"><input type="checkbox" data-testid="cap-on" checked={r.enabled !== false} onChange={(e) => setR({ ...r, enabled: e.currentTarget.checked })} /> <b>{tc('capApply')}</b></label>
      {r.enabled === false && <p class="banner warn small">{tc('capOffHelp')}</p>}
      <div class="cy-grid" style={r.enabled === false ? { opacity: 0.5 } : undefined}>
        {cap('head', tc('capHead'))}
        {cap('manager', tc('capManager'))}
        {cap('supervisor', tc('capSupervisor'))}
        {cap('kam', tc('capKam'))}
      </div>
      <div data-testid="min-cases" style={r.enabled === false ? { opacity: 0.5 } : undefined}>
        <b class="small">{tc('minTitle')}</b>
        <p class="muted small">{tc('minHelp')}</p>
        <div class="cy-grid">
          {min('head', tc('minHead'))}
          {min('manager', tc('minManager'))}
          {min('supervisor', tc('minSupervisor'))}
          {min('kam', tc('minKam'))}
        </div>
      </div>
      <label><input type="checkbox" checked disabled /> {tc('rule1On')}</label><br />
      <label><input type="checkbox" disabled={r.enabled === false} checked={r.rule2} onChange={(e) => setR({ ...r, rule2: e.currentTarget.checked })} /> {tc('rule2On')}</label>
      <div class="small" style={{ margin: '0.2em 0 0.4em 1.6em' }} role="radiogroup" aria-label={tc('baseTitle')} data-testid="cap-base">
        <label><input type="radio" name="capbase" disabled={r.enabled === false || !r.rule2} checked={r.base !== 'group'} onChange={() => setR({ ...r, base: 'own' })} /> {tc('baseOwn')}</label>{' '}
        <label><input type="radio" name="capbase" disabled={r.enabled === false || !r.rule2} checked={r.base === 'group'} onChange={() => setR({ ...r, base: 'group' })} /> {tc('baseGroup')}</label>
      </div>
      <label><input type="checkbox" disabled={r.enabled === false} checked={r.rule3} onChange={(e) => setR({ ...r, rule3: e.currentTarget.checked })} /> {tc('rule3On')}</label>
      <h3>{tc('exceptions')}</h3>
      <p class="muted small">{tc('exceptionsHelp')}</p>
      <table class="ad-table cy-table">
        <thead><tr><th>{tc('excName')}</th><th>{tc('excRole')}</th><th class="num">{tc('excPct')}</th><th /></tr></thead>
        <tbody>
          {r.exceptions.map((e, i) => (
            <tr key={i}>
              <td><select value={e.name} aria-label={tc('excName')} data-testid="exc-name" onChange={(ev) => setR({ ...r, exceptions: r.exceptions.map((x, j) => (j === i ? { ...x, name: ev.currentTarget.value } : x)) })}>
                <option value="">{tc('excPick')}</option>
                {e.name && !(people.data ?? []).some((p) => p.name.toLowerCase() === e.name.toLowerCase()) && <option value={e.name}>{e.name}</option>}
                <optgroup label={tc('excHeads')}>{(people.data ?? []).filter((p) => p.role === 'head').map((p) => <option key={`h${p.name}`} value={p.name}>{p.name}</option>)}</optgroup>
                <optgroup label={tc('excManagers')}>{(people.data ?? []).filter((p) => p.role === 'manager').map((p) => <option key={`m${p.name}${p.dept}`} value={p.name}>{p.name} · {p.dept}</option>)}</optgroup>
                <optgroup label={tc('excSupervisors')}>{(people.data ?? []).filter((p) => p.role === 'supervisor').map((p) => <option key={`s${p.name}${p.dept}`} value={p.name}>{p.name} · {p.dept}</option>)}</optgroup>
              </select></td>
              <td class="small muted">{(() => { const p = (people.data ?? []).find((x) => x.name.toLowerCase() === e.name.toLowerCase()); return p ? `${p.role === 'head' ? tc('lvHead') : p.role === 'manager' ? tc('lvManager') : tc('lvSupervisor')} · ${p.dept}` : ''; })()}</td>
              <td class="num"><input type="number" min={0} max={100} value={e.pct} aria-label={tc('excPct')} onInput={(ev) => setR({ ...r, exceptions: r.exceptions.map((x, j) => (j === i ? { ...x, pct: Number(ev.currentTarget.value) } : x)) })} /></td>
              <td><button type="button" class="btn link" onClick={() => setR({ ...r, exceptions: r.exceptions.filter((_x, j) => j !== i) })}>{tc('remove')}</button></td>
            </tr>
          ))}
        </tbody>
      </table>
      <div class="actions">
        <button type="button" class="btn" onClick={() => setR({ ...r, exceptions: [...r.exceptions, { name: '', pct: r.caps.supervisor }] })}>{tc('addException')}</button>
        <button type="button" class="btn primary" disabled={busy} onClick={() => void save()}>{tc('save')}</button>
      </div>
      <Saver busy={busy} err={err} msg={msg} />
    </Section>
  );
}

function DeptRow({ d, channels, onSaved }: { d: DepartmentDto; channels: { channel: string; grp: string }[]; onSaved: () => void }) {
  useLang();
  const [ws, setWs] = useState<Workspace>(d.workspace === 'ka' ? 'ka' : 'ops');
  const [sort, setSort] = useState(String(d.sort ?? 0));
  const [text, setText] = useState(channels.map((c) => c.channel).join(', '));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  async function save() {
    setBusy(true);
    setErr(null);
    setMsg(null);
    try {
      await api('PUT', `/api/admin/departments/${d.id}/workspace`, { workspace: ws, sort: Number(sort) || 0 });
      const list = text.split(',').map((s) => s.trim()).filter(Boolean);
      await api('PUT', `/api/admin/departments/${d.id}/channels`, { channels: list.map((channel) => ({ channel, grp: d.code })) });
      setMsg(tc('saved'));
      onSaved();
    } catch (x) {
      setErr(errText(x));
    } finally {
      setBusy(false);
    }
  }
  return (
    <tr data-testid="dept-setup">
      <td><b>{d.name}</b><div class="muted small">{d.code}</div></td>
      <td><select value={ws} aria-label={tc('workspace')} onChange={(e) => setWs(e.currentTarget.value as Workspace)}>
        <option value="ops">{WS_LABEL('ops')}</option><option value="ka">{WS_LABEL('ka')}</option></select></td>
      <td><input type="number" value={sort} aria-label={tc('order')} onInput={(e) => setSort(e.currentTarget.value)} style={{ width: '5em' }} /></td>
      <td><input value={text} aria-label={tc('channels')} placeholder="TT DMM, TT Outer" onInput={(e) => setText(e.currentTarget.value)} /></td>
      <td><button type="button" class="btn" disabled={busy} onClick={() => void save()}>{tc('save')}</button><Saver busy={false} err={err} msg={msg} /></td>
    </tr>
  );
}

function DeptSetup() {
  useLang();
  const depts = useResource<{ departments: DepartmentDto[] }>('/api/admin/departments');
  const orgs = useAsync(async () => {
    const [ops, ka] = await Promise.all([api<OrgDto>('GET', '/api/data/ops/org'), api<OrgDto>('GET', '/api/data/ka/org')]);
    return [...ops.depts, ...ka.depts];
  }, []);
  const chans = (id: number) => orgs.data?.find((d) => d.id === id)?.channels ?? [];
  const hist = useResource<{ changes: SetupChange[] }>('/api/admin/departments/setup-history');
  return (
    <Section title={tc('deptSetupTitle')}>
      <p class="muted small">{tc('deptSetupHelp')}</p>
      {(depts.error || orgs.error) && <div class="alert">{depts.error ?? orgs.error}</div>}
      {depts.data && orgs.data && (
        <TableWrap><table class="ad-table cy-table">
          <thead><tr><th>{tc('head')}</th><th>{tc('workspace')}</th><th>{tc('order')}</th><th>{tc('channels')}</th><th /></tr></thead>
          <tbody>{depts.data.departments.map((d) => <DeptRow key={`${d.id}${d.workspace}${d.sort}${chans(d.id).map((c) => c.channel).join()}`} d={d} channels={chans(d.id)} onSaved={() => { depts.reload(); orgs.reload(); hist.reload(); }} />)}</tbody>
        </table></TableWrap>
      )}
      <SetupHistory hist={hist} onUndone={() => { depts.reload(); orgs.reload(); hist.reload(); }} />
    </Section>
  );
}

/** Every change to the Heads' channels and workspace, with what it was before and an undo. */
function SetupHistory({ hist, onUndone }: { hist: ReturnType<typeof useResource<{ changes: SetupChange[] }>>; onUndone: () => void }) {
  const [lang] = useLang();
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  async function undo(c: SetupChange) {
    setErr(null); setMsg(null);
    try {
      await api('POST', `/api/admin/departments/setup-history/${c.id}/undo`, {});
      setMsg(tc('shUndone', { dept: c.dept, value: c.before ?? '' }));
      onUndone();
    } catch (x) {
      setErr(errText(x));
    }
  }
  const list = hist.data?.changes ?? [];
  return (
    <details class="card ad-card" data-testid="setup-history" open={list.length > 0}>
      <summary><b>{tc('shTitle')}</b> <span class="muted small">({list.length})</span></summary>
      <p class="small muted">{tc('shHelp')}</p>
      {hist.error && <div class="alert">{hist.error}</div>}
      {msg && <div class="banner ok" role="status">{msg}</div>}
      {err && <div class="alert" role="alert">{err}</div>}
      {list.length === 0 ? <p class="muted small">{tc('shNone')}</p> : (
        <TableWrap style={{ maxHeight: '320px' }}><table class="ad-table cy-table">
          <thead><tr><th>{tc('shWhen')}</th><th>{tc('head')}</th><th>{tc('shWhat')}</th><th>{tc('shBefore')}</th><th>{tc('shAfter')}</th><th /></tr></thead>
          <tbody>{list.map((c) => (
            <tr key={c.id} data-testid="setup-change">
              <td class="small">{fmtDateTime(c.at, lang)}<div class="muted">{c.by ?? ''}</div></td>
              <td><b>{c.dept}</b></td>
              <td class="small">{c.kind === 'channels' ? tc('channels') : tc('workspace')}</td>
              <td class="small">{c.before ?? <span class="muted">{tc('shNotRecorded')}</span>}</td>
              <td class="small">{c.after}</td>
              <td>{c.undoable && <ConfirmButton label={tc('shUndo')} question={tc('shUndoQ', { dept: c.dept, value: c.before ?? '' })} yesLabel={tc('shUndo')} danger={false} testId="setup-undo" onConfirm={() => undo(c)} />}</td>
            </tr>
          ))}</tbody>
        </table></TableWrap>
      )}
    </details>
  );
}

function CdRoles() {
  useLang();
  const users = useResource<{ users: UserDto[] }>('/api/admin/users');
  const roles = useResource<{ roles: { userId: number; workspace: Workspace }[] }>('/api/admin/cd-roles');
  const [err, setErr] = useState<string | null>(null);
  async function toggle(u: UserDto, w: Workspace, on: boolean) {
    setErr(null);
    const cur = (roles.data?.roles ?? []).filter((r) => r.userId === u.id).map((r) => r.workspace);
    const cd = on ? [...new Set([...cur, w])] : cur.filter((x) => x !== w);
    try {
      await api('PUT', `/api/admin/users/${u.id}/cd`, { cd });
      roles.reload();
    } catch (x) {
      setErr(errText(x));
    }
  }
  const has = (id: number, w: Workspace) => !!roles.data?.roles.some((r) => r.userId === id && r.workspace === w);
  return (
    <Section title={tc('cdRolesTitle')}>
      <p class="muted small">{tc('cdRolesHelp')}</p>
      {err && <div class="alert" role="alert">{err}</div>}
      {users.data && roles.data && (
        <TableWrap><table class="ad-table cy-table">
          <thead><tr><th>{tc('user')}</th><th>{WS_LABEL('ops')}</th><th>{WS_LABEL('ka')}</th></tr></thead>
          <tbody>{users.data.users.filter((u) => u.active).map((u) => (
            <tr key={u.id}>
              <td>{u.name}<div class="muted small">{u.username}</div></td>
              {(['ops', 'ka'] as Workspace[]).map((w) => (
                <td key={w}><input type="checkbox" aria-label={`${u.name} ${WS_LABEL(w)}`} checked={has(u.id, w)} onChange={(e) => void toggle(u, w, e.currentTarget.checked)} /></td>
              ))}
            </tr>
          ))}</tbody>
        </table></TableWrap>
      )}
    </Section>
  );
}

type BrandDto = { company: string; logo: string | null; logoW: number; logoH: number };

/** The company name and logo printed at the top of the approval template. */
function BrandForm() {
  useLang();
  const res = useResource<BrandDto>('/api/data/ops/approval-brand');
  const [b, setB] = useState<BrandDto | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  useEffect(() => { if (res.data) setB(res.data); }, [res.data]);
  function pick(file: File | undefined) {
    if (!file || !b) return;
    setErr(null);
    if (!/^image\/(png|jpeg)$/.test(file.type)) { setErr(tc('brandLogoType')); return; }
    const reader = new FileReader();
    reader.onload = () => {
      const url = String(reader.result);
      const img = new Image();
      img.onload = () => setB({ ...b, logo: url, logoW: img.naturalWidth, logoH: img.naturalHeight });
      img.onerror = () => setErr(tc('brandLogoType'));
      img.src = url;
    };
    reader.readAsDataURL(file);
  }
  async function save() {
    if (!b) return;
    setBusy(true); setErr(null); setMsg(null);
    try {
      setB(await api<BrandDto>('PUT', '/api/admin/approval-brand', b));
      setMsg(tc('saved'));
    } catch (x) {
      setErr(errText(x));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Section title={tc('brandTitle')}>
      <p class="muted small">{tc('brandHelp')}</p>
      {b && (
        <div class="cy-brand" data-testid="brand-form">
          <label>{tc('brandCompany')}{' '}
            <input type="text" value={b.company} maxLength={120} data-testid="brand-company" onInput={(e) => setB({ ...b, company: e.currentTarget.value })} />
          </label>
          <div class="toolbar">
            {b.logo ? <img src={b.logo} alt={tc('brandLogo')} style={{ height: '48px' }} /> : <span class="muted small">{tc('brandNoLogo')}</span>}
            <label class="btn">{tc('brandLogoPick')}<input type="file" accept="image/png,image/jpeg" hidden data-testid="brand-logo" onChange={(e) => pick(e.currentTarget.files?.[0])} /></label>
            {b.logo && <button type="button" class="btn" onClick={() => setB({ ...b, logo: null, logoW: 0, logoH: 0 })}>{tc('brandLogoRemove')}</button>}
            <button type="button" class="btn primary" data-testid="brand-save" disabled={busy} onClick={() => void save()}>{tc('save')}</button>
          </div>
        </div>
      )}
      <Saver busy={busy} err={err ?? res.error} msg={msg} />
    </Section>
  );
}

/** The admin's own approval template: the download fills it with the numbers. */
function TemplateForm() {
  useLang();
  const res = useResource<{ name: string; data: string | null; uploadedAt: string | null }>('/api/data/ops/approval-template');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  async function upload(file: File | undefined) {
    if (!file) return;
    setErr(null); setMsg(null);
    if (!/\.(xlsx|xlsm)$/i.test(file.name) || file.size > 1_400_000) { setErr(tc('tplBad')); return; }
    setBusy(true);
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      let bin = '';
      for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      await api('PUT', '/api/admin/approval-template', { name: file.name, data: btoa(bin) });
      res.reload(); setMsg(tc('saved'));
    } catch (x) { setErr(errText(x)); } finally { setBusy(false); }
  }
  async function remove() {
    setBusy(true); setErr(null); setMsg(null);
    try { await api('PUT', '/api/admin/approval-template', { data: null }); res.reload(); setMsg(tc('saved')); } catch (x) { setErr(errText(x)); } finally { setBusy(false); }
  }
  const has = !!res.data?.data;
  return (
    <Section title={tc('tplTitle')}>
      <p class="muted small">{tc('tplHelp')}</p>
      <div class="toolbar" data-testid="tpl-form">
        <span class="small" data-testid="tpl-current">{has ? tc('tplCurrent', { name: res.data!.name }) : tc('tplNone')}</span>
        <label class="btn primary">{tc('tplPick')}<input type="file" accept=".xlsx,.xlsm" hidden data-testid="tpl-file" disabled={busy} onChange={(e) => { void upload(e.currentTarget.files?.[0]); e.currentTarget.value = ''; }} /></label>
        {has && <button type="button" class="btn" data-testid="tpl-remove" disabled={busy} onClick={() => void remove()}>{tc('tplRemove')}</button>}
      </div>
      <Saver busy={busy} err={err ?? res.error} msg={msg} />
    </Section>
  );
}

type MailServer = { host: string; port: number; address: string };
type MailDto = { copy: string[]; on: boolean; configured: boolean; appUrl: boolean; withEmail: number; accounts: number; server: MailServer | null };

const MAIL_ERRORS = ['mail_host', 'mail_port', 'mail_address', 'mail_password', 'mail_secret', 'mail_to', 'mail_none'] as const;
/** The server answers with a code: said in plain words. */
function mailErr(x: unknown): string {
  const code = x instanceof ApiError ? MAIL_ERRORS.find((e) => e === x.body.detail) : undefined;
  return code ? tc(code) : errText(x);
}
/** Why a test email was not sent. */
function testReason(reason: string | null): string {
  switch (reason) {
    case 'connect': return tc('mailFail_connect');
    case 'tls': return tc('mailFail_tls');
    case 'timeout': return tc('mailFail_timeout');
    case 'auth': return tc('mailFail_auth');
    case 'password': return tc('mailFail_password');
    default: return tc('mailFail_code', { code: reason ?? '' });
  }
}

/** The mailbox the portal sends from (SMTP). The saved password is never sent back to the page. */
function MailServerForm({ saved, onChange }: { saved: MailServer | null; onChange: () => void }) {
  useLang();
  const [host, setHost] = useState(saved?.host ?? '');
  const [port, setPort] = useState(saved?.port ?? 465);
  const [address, setAddress] = useState(saved?.address ?? '');
  const [password, setPassword] = useState('');
  const [to, setTo] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const same = !!saved && saved.host === host.trim().toLowerCase() && saved.address === address.trim();
  const dirty = !same || saved.port !== port || password !== '';
  async function act(work: () => Promise<string>) {
    setBusy(true); setErr(null); setMsg(null);
    try { setMsg(await work()); } catch (x) { setErr(mailErr(x)); } finally { setBusy(false); }
  }
  const save = () => act(async () => {
    await api('PUT', '/api/admin/mail/server', { host, port, address, ...(password ? { password } : {}) });
    setPassword('');
    onChange();
    return tc('mailSrvSaved');
  });
  const remove = () => act(async () => {
    await api('DELETE', '/api/admin/mail/server', {});
    setHost(''); setPort(465); setAddress(''); setPassword('');
    onChange();
    return tc('mailSrvRemoved');
  });
  const test = () => act(async () => {
    const r = await api<{ sent: boolean; reason: string | null }>('POST', '/api/admin/mail/test', { to });
    if (!r.sent) throw new Error(testReason(r.reason));
    return tc('mailTestSent', { to: to.trim() });
  });
  return (
    <div class="mail-server" data-testid="mail-server">
      <h3>{tc('mailSrvTitle')}</h3>
      <p class="muted small">{tc('mailSrvHelp')}</p>
      <form class="mail-server-grid" autocomplete="off" onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <label>{tc('mailSrvHost')}<input type="text" dir="ltr" value={host} placeholder="mail.example.com" data-testid="smtp-host" onInput={(e) => setHost(e.currentTarget.value)} /></label>
        <label>{tc('mailSrvPort')}
          <select value={port} data-testid="smtp-port" onChange={(e) => setPort(Number(e.currentTarget.value))}>
            <option value={465}>465 (SSL/TLS)</option><option value={587}>587 (STARTTLS)</option><option value={2525}>2525 (STARTTLS)</option>
          </select>
        </label>
        <label>{tc('mailSrvAddress')}<input type="email" dir="ltr" value={address} placeholder="targets@example.com" data-testid="smtp-address" onInput={(e) => setAddress(e.currentTarget.value)} /></label>
        <label>{tc('mailSrvPassword')}<input type="password" dir="ltr" autocomplete="new-password" value={password} placeholder={same ? tc('mailSrvKeep') : ''} data-testid="smtp-password" onInput={(e) => setPassword(e.currentTarget.value)} /></label>
        <div class="toolbar">
          <button type="submit" class="btn primary" data-testid="smtp-save" disabled={busy || !dirty || !host.trim() || !address.trim() || (!same && !password)}>{tc('save')}</button>
          {saved && <ConfirmButton label={tc('mailSrvRemove')} question={tc('mailSrvRemoveAsk')} yesLabel={tc('mailSrvRemove')} testId="smtp-remove" disabled={busy} onConfirm={() => void remove()} />}
        </div>
      </form>
      {saved && (
        <form class="toolbar" onSubmit={(e) => { e.preventDefault(); void test(); }}>
          <label>{tc('mailTestTo')} <input type="email" dir="ltr" value={to} data-testid="smtp-test-to" onInput={(e) => setTo(e.currentTarget.value)} /></label>
          <button type="submit" class="btn" data-testid="smtp-test" disabled={busy || dirty || !to.trim()}>{tc('mailTestBtn')}</button>
        </form>
      )}
      <Saver busy={busy} err={err} msg={msg} />
    </div>
  );
}

/** Target emails: on/off, whether the mail service is set up, and each person's email from an Excel file. */
/** Admin addresses that get a confirmation each time targets are emailed. */
function MailCopyForm({ saved, onChange }: { saved: string[]; onChange: () => void }) {
  useLang();
  const [text, setText] = useState(saved.join(', '));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const emails = text.split(/[\s,;]+/).filter(Boolean);
  async function save() {
    setBusy(true); setErr(null); setMsg(null);
    try {
      const r = await api<{ emails: string[] }>('PUT', '/api/admin/mail/copy', { emails });
      setText(r.emails.join(', ')); setMsg(r.emails.length ? tc('mailCopySaved', { n: r.emails.length }) : tc('mailCopyOff')); onChange();
    } catch (x) { setErr(errText(x)); } finally { setBusy(false); }
  }
  return (
    <div class="mail-server" data-testid="mail-copy">
      <h3>{tc('mailCopyTitle')}</h3>
      <p class="muted small">{tc('mailCopyHelp')}</p>
      <form class="mail-server-grid" onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <label class="mail-copy-in">{tc('mailCopyTo')}<input type="text" dir="ltr" value={text} placeholder="admin1@example.com, admin2@example.com" data-testid="copy-emails" onInput={(e) => setText(e.currentTarget.value)} /></label>
        <div class="toolbar"><button type="submit" class="btn primary" data-testid="copy-save" disabled={busy || emails.join().toLowerCase() === saved.join()}>{tc('save')}</button></div>
      </form>
      <Saver busy={busy} err={err} msg={msg} />
    </div>
  );
}

function MailForm() {
  useLang();
  const res = useResource<MailDto>('/api/admin/mail');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  async function toggle(on: boolean) {
    setBusy(true); setErr(null); setMsg(null);
    try { await api('PUT', '/api/admin/mail', { on }); res.reload(); setMsg(tc('saved')); } catch (x) { setErr(errText(x)); } finally { setBusy(false); }
  }
  async function readEmails(file: File | undefined) {
    if (!file) return;
    setBusy(true); setErr(null); setMsg(null);
    try {
      const { readSheets } = await import('../../excel');
      const { findHeader, cellText } = await import('../../cycle/parsers');
      const rows: { id?: string; name?: string; email: string }[] = [];
      for (const sh of await readSheets(file)) {
        const h = findHeader(sh.data, { email: ['Email', 'E-mail', 'Email Address', 'Mail'], id: ['Employee ID', 'ID', 'Emp ID', 'Staff ID'], name: ['Name', 'Employee Name', 'Full Name'] }, ['email']);
        if (!h || (h.col.id === undefined && h.col.name === undefined)) continue;
        for (const r of sh.data.slice(h.row + 1)) {
          if (!Array.isArray(r)) continue;
          const email = cellText(r[h.col.email!]);
          const idv = h.col.id === undefined ? '' : (typeof r[h.col.id] === 'number' ? String(r[h.col.id]) : cellText(r[h.col.id]));
          const name = h.col.name === undefined ? '' : cellText(r[h.col.name]);
          if (email) rows.push({ ...(idv ? { id: idv } : {}), ...(name ? { name } : {}), email });
        }
      }
      if (!rows.length) throw new Error(tc('mailNoCols'));
      const r = await api<{ matched: number; notFound: string[]; invalid: string[] }>('POST', '/api/admin/user-emails', { rows, mode: 'replace' });
      setMsg(tc('mailLoaded', { n: r.matched }) + (r.notFound.length ? ` ${tc('urIdsNotFound', { list: r.notFound.slice(0, 15).join(', ') })}` : '') + (r.invalid.length ? ` ${tc('mailInvalid', { list: r.invalid.slice(0, 10).join(', ') })}` : ''));
      res.reload();
    } catch (x) {
      setErr(errText(x));
    } finally {
      setBusy(false);
    }
  }
  const m = res.data;
  return (
    <Section title={tc('mailTitle')}>
      <p class="muted small">{tc('mailHelp')}</p>
      {m && (
        <div data-testid="mail-form">
          <label><input type="checkbox" data-testid="mail-on" checked={m.on} disabled={busy} onChange={(e) => void toggle(e.currentTarget.checked)} /> <b>{tc('mailOn')}</b></label>
          <ul class="small">
            <li>{m.configured ? tc('mailReady') : <span class="bad">{tc('mailNotReady')}</span>}</li>
            {!m.appUrl && <li class="bad">{tc('mailNoUrl')}</li>}
            <li data-testid="mail-count">{tc('mailCount', { n: m.withEmail, of: m.accounts })}</li>
          </ul>
          <label class="btn">{tc('mailRead')}<input type="file" accept=".xlsx,.xlsm" hidden data-testid="mail-file" onChange={(e) => { void readEmails(e.currentTarget.files?.[0]); e.currentTarget.value = ''; }} /></label>
          <span class="muted small"> {tc('mailReadHelp')}</span>
          <MailServerForm saved={m.server} onChange={res.reload} />
          <MailCopyForm saved={m.copy} onChange={res.reload} />
        </div>
      )}
      <Saver busy={busy} err={err ?? res.error} msg={msg} />
    </Section>
  );
}

type TargetMails = { months: { id: number; period: string }[]; monthId: number | null; rows: { nodeId: number; name: string; nodeName: string; email: string | null; total: number; sentAt: string | null }[] };
const MAIL_GROUP = 10;

/** Email their target of a month to everyone who has it: the list is checked first, nothing is sent before "Send". */
function SendTargets() {
  const [lang] = useLang();
  const [open, setOpen] = useState(false);
  const [month, setMonth] = useState<number | null>(null);
  const res = useResource<TargetMails>(open ? `/api/admin/mail/targets${month ? `?month=${month}` : ''}` : null);
  const [off, setOff] = useState<Set<number>>(new Set());
  const [done, setDone] = useState<number | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const d = res.data;
  // Ticked at first: everyone with an address who was not emailed yet.
  useEffect(() => { setOff(new Set((d?.rows ?? []).filter((r) => r.sentAt).map((r) => r.nodeId))); }, [d]);
  const rows = d?.rows ?? [];
  const picked = rows.filter((r) => r.email && !off.has(r.nodeId));
  const noMail = rows.filter((r) => !r.email).length;
  const running = done !== null;
  const flip = (id: number) => setOff((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  async function sendAll() {
    setErr(null); setMsg(null); setDone(0);
    let sent = 0;
    const failed: string[] = [];
    let since = '';
    try {
      for (let i = 0; i < picked.length; i += MAIL_GROUP) {
        const part = picked.slice(i, i + MAIL_GROUP);
        const r = await api<{ at: string; results: { nodeId: number; sent: boolean; reason: string | null }[] }>('POST', '/api/admin/mail/targets', { monthId: d!.monthId, nodeIds: part.map((x) => x.nodeId) });
        since ||= r.at;
        const by = new Map(r.results.map((x) => [x.nodeId, x]));
        for (const x of part) { if (by.get(x.nodeId)?.sent) sent++; else failed.push(x.name); }
        setDone(i + part.length);
        // The whole group failed: the mailbox has a problem or its hourly limit is reached, so stop here.
        if (r.results.length && r.results.every((x) => !x.sent)) { setErr(tc('tmStopped', { why: testReason(r.results[0]!.reason) })); break; }
      }
      const copy = await api<{ to: number }>('POST', '/api/admin/mail/targets/confirm', { monthId: d!.monthId, nodeIds: picked.map((x) => x.nodeId), since }).catch(() => ({ to: 0 }));
      setMsg(tc('tmDone', { n: sent }) + (copy.to ? ` ${tc('tmCopied', { n: copy.to })}` : '') + (failed.length ? ` ${tc('tmFailed', { list: failed.slice(0, 10).join(', ') })}` : ''));
    } catch (x) { setErr(mailErr(x)); } finally { setDone(null); res.reload(); }
  }
  return (
    <Section title={tc('tmTitle')}>
      <p class="muted small">{tc('tmHelp')}</p>
      {!open && <button type="button" class="btn" data-testid="tm-open" onClick={() => setOpen(true)}>{tc('tmOpen')}</button>}
      {open && d && (
        <div data-testid="tm-form">
          {rows.length === 0 && <p class="muted">{tc('tmNone')}</p>}
          {rows.length > 0 && (
            <>
              <div class="toolbar">
                <label>{tc('targetMonth')} <select value={d.monthId ?? ''} disabled={running} data-testid="tm-month" onChange={(e) => { setMsg(null); setErr(null); setMonth(Number(e.currentTarget.value)); }}>
                  {d.months.map((m) => <option key={m.id} value={m.id}>{fmtPeriod(m.period, lang)}</option>)}
                </select></label>
                <ConfirmButton label={tc('tmSend', { n: picked.length })} question={tc('tmAsk', { n: picked.length })} yesLabel={tc('tmYes')} danger={false} testId="tm-send" disabled={running || !picked.length} onConfirm={() => void sendAll()} />
                <button type="button" class="btn link" disabled={running} onClick={() => setOff(new Set())}>{tc('tmAll')}</button>
                <button type="button" class="btn link" disabled={running} onClick={() => setOff(new Set(rows.map((r) => r.nodeId)))}>{tc('tmNobody')}</button>
                {running && <span role="status">{tc('tmRunning', { n: done, of: picked.length })}</span>}
              </div>
              {noMail > 0 && <p class="small warn-text" data-testid="tm-no-mail">{tc('tmNoMail', { n: noMail })}</p>}
              <TableWrap class="cy-tall">
                <table class="ad-table cy-table tm-table" data-testid="tm-table">
                  <thead><tr><th>{tc('tmPick')}</th><th>{tc('tmName')}</th><th>{tc('tmNode')}</th><th>{tc('urEmail')}</th><th class="num">{tc('target')}</th><th>{tc('tmSent')}</th></tr></thead>
                  <tbody>{rows.map((r) => (
                    <tr key={r.nodeId}>
                      <td><input type="checkbox" aria-label={r.name} checked={!!r.email && !off.has(r.nodeId)} disabled={running || !r.email} onChange={() => flip(r.nodeId)} /></td>
                      <td>{r.name}</td><td>{r.nodeName}</td>
                      <td>{r.email ? <bdi>{r.email}</bdi> : <span class="warn-text">{tc('tmNoAddr')}</span>}</td>
                      <td class="num">{fmtNum(r.total)}</td>
                      <td>{r.sentAt ? fmtDateTime(r.sentAt, lang) : <span class="muted">{tc('tmNotYet')}</span>}</td>
                    </tr>
                  ))}</tbody>
                </table>
              </TableWrap>
            </>
          )}
        </div>
      )}
      <Saver busy={false} err={err ?? res.error} msg={msg} />
    </Section>
  );
}

export function CycleSetup() {
  useLang();
  return (
    <section class="cycle" data-testid="cycle-setup">
      <PageHead title={tc('setupTitle')} intro={tc('setupIntro')} />
      <RulesForm />
      <DeptSetup />
      <SalesAttrForm />
      <Oz8RatesForm />
      <CdRoles />
      <MailForm />
      <SendTargets />
      <BrandForm />
      <TemplateForm />
    </section>
  );
}
