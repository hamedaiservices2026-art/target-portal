// The distribution table: header, filter row, collapsible group rows with member
// subtotals, and one row per pack with an input per team member. Pack rows are
// a component that only re-renders when its own props change, so typing in
// one cell does not redraw the other 41 packs.
import { Component, type ComponentChild } from 'preact';
import { useContext } from 'preact/hooks';
import type { PackCheck } from '../../shared/rules';
import type { PackGroup } from '../../shared/types';
import { fmtNum, t, tf, type Lang, type TextKey } from '../i18n';
import { FilterRow, type FilterLabels, type FilterState } from './Filters';
import { StatusBadge } from './StatusBadge';
import { BenchCells, BenchHead, BenchTt, sumBench, type BenchFn } from '../pages/cycle/DistributeExtras';
import { tc } from '../cycle/i18n';
import { TableWrap } from './TableWrap';

/** A pack's live state, derived from its raw cell texts (cached per raw array). */
export interface PackInfo {
  /** Parsed cases per member; NaN where the text is not a valid number. */
  nums: number[];
  invalid: boolean[];
  anyInvalid: boolean;
  check: PackCheck;
}

export interface Member {
  key: string;
  /** Column header, first line (e.g. "Route 314023" or a node name). */
  title: string;
  /** Column header, second line (e.g. "Salesman 42059" or the manager). */
  sub: string;
  /** Accessible name part for the member's cells. */
  aria: string;
}

export type CellHandler = (pack: string, i: number, value: string) => void;
export type PackHandler = (pack: string, i: number) => void;

const GROUP_LABEL: Record<PackGroup, TextKey> = { CSD: 'dsGroupCSD', Water: 'dsGroupWater', 'LRB-Others': 'dsGroupLRB' };

interface RowProps {
  pack: string;
  /** Position of the pack in the month (used for element ids: codes may hold spaces). */
  idx: number;
  /** Key Account: show the target before the TT under each number. */
  ttOn?: boolean;
  total: number;
  starts: number[];
  raw: string[];
  info: PackInfo;
  vis: number[];
  members: Member[];
  editable: boolean;
  lang: Lang;
  onCell: CellHandler;
  onCommit: PackHandler;
  onReset: (pack: string) => void;
  /** Sales benchmarks per member (when "Show average sales, YAGO and PAGO" is on). */
  bench?: BenchFn;
}

/** A number (or "x / y") kept left-to-right inside Arabic text: "-21" never shows as "21-". */
const ltr = (text: string) => <bdi dir="ltr">{text}</bdi>;
const signed = (d: number) => ltr(`${d > 0 ? '+' : ''}${fmtNum(d)}`);

/** `tf` that keeps the {placeholders} as nodes (so numbers can be isolated). */
function tparts(key: TextKey, vars: Record<string, ComponentChild>): ComponentChild[] {
  return t(key).split(/(\{\w+\})/).filter(Boolean).map((part) => {
    const m = /^\{(\w+)\}$/.exec(part);
    return m && m[1]! in vars ? vars[m[1]!] : part;
  });
}

function hintFor(info: PackInfo, start: number, i: number): { text: ComponentChild[]; cls: string } {
  if (info.invalid[i]) return { text: [t('dsHintInvalid')], cls: 'd bad' };
  const d = (info.nums[i] ?? 0) - start;
  if (d === 0) return { text: tparts('dsHintStart', { n: ltr(fmtNum(start)) }), cls: 'd' };
  return { text: tparts('dsHintFrom', { d: signed(d), n: ltr(fmtNum(start)) }), cls: d > 0 ? 'd up' : 'd down' };
}

/** Key Account: the target before the TT sales were added (the number minus its TT avg). */
function beforeTt(v: number, b: { tt?: number } | undefined) {
  if (!b || b.tt === undefined) return null;
  return <span class="gsub op" data-testid="before-tt">{tc('beforeTt')} {fmtNum(Math.round(v - b.tt))}</span>;
}

class PackRow extends Component<RowProps> {
  shouldComponentUpdate(next: RowProps): boolean {
    const cur = this.props as unknown as Record<string, unknown>;
    const nxt = next as unknown as Record<string, unknown>;
    for (const k in nxt) if (cur[k] !== nxt[k]) return true;
    return false;
  }

  render() {
    const { pack, idx, total, starts, raw, info, vis, members, editable, onCell, onCommit, onReset, bench } = this.props;
    const { check } = info;
    return (
      <tr data-pack={pack} class={check.ok && !info.anyInvalid ? undefined : 'bad'}>
        <td class="s pack">{pack}</td>
        <td class="tgt">{fmtNum(total)}{this.props.ttOn && bench ? beforeTt(total, sumBench(vis.map((i) => bench(pack, i)))) : null}</td>
        {bench && <BenchCells v={total} b={sumBench(vis.map((i) => bench(pack, i)))} team />}
        {vis.map((i) => {
          const start = starts[i] ?? 0;
          const hint = hintFor(info, start, i);
          const overCap = !info.invalid[i] && Math.abs((info.nums[i] ?? 0) - start) > (check.caps[i] ?? check.cap);
          const hintId = `h-${idx}-${i}`;
          return [
            <td key={i}>
              <div class={`cell${info.invalid[i] || overCap ? ' over' : ''}`}>
                <input
                  type="text" inputMode="numeric" dir="ltr" autoComplete="off" spellcheck={false}
                  value={raw[i] ?? ''} disabled={!editable}
                  aria-label={`${pack} · ${members[i]?.aria ?? ''}`}
                  aria-invalid={info.invalid[i] ? 'true' : undefined}
                  aria-describedby={hintId}
                  onInput={(e) => onCell(pack, i, (e.target as HTMLInputElement).value)}
                  onBlur={() => onCommit(pack, i)}
                />
                <span id={hintId} class={hint.cls} data-testid={`hint-${pack}-${i}`}>{hint.text}</span>
                {this.props.ttOn && bench ? beforeTt(Number.isFinite(info.nums[i]) ? info.nums[i]! : 0, bench(pack, i)) : null}
              </div>
            </td>,
            bench ? <BenchCells key={`b${i}`} v={Number.isFinite(info.nums[i]) ? info.nums[i]! : 0} b={sumBench([bench(pack, i)])} /> : null,
          ];
        })}
        {(() => { const rem = total - info.nums.reduce((a, n) => a + (Number.isFinite(n) ? n : 0), 0); return <td class={`cd-rem${rem ? ' bad' : ''}`} data-testid={`rem-${pack}`}><b>{rem > 0 ? '+' : ''}{fmtNum(rem)}</b></td>; })()}
        <td>
          <span class={`moved${check.moved > check.cap && !check.ok ? ' bad' : ''}`} data-testid={`moved-${pack}`}>
            {ltr(`${fmtNum(check.moved)} / ${fmtNum(check.cap)}`)}
          </span>
        </td>
        <td class="s"><StatusBadge check={check} testId={`status-${pack}`} /></td>
        <td>
          {editable && (
            <button type="button" class="reset" aria-label={tf('dsResetLabel', { pack })} onClick={() => onReset(pack)}>
              {t('dsReset')}
            </button>
          )}
        </td>
      </tr>
    );
  }
}

export interface TableGroup {
  grp: PackGroup;
  /** Packs kept after "hide zero", in display order. */
  all: string[];
  /** Of those, the ones passing the search and filters. */
  shown: string[];
}

export function DistributionTable(props: {
  groups: TableGroup[];
  members: Member[];
  vis: number[];
  totals: Record<string, number>;
  starts: Record<string, number[]>;
  raw: Record<string, string[]>;
  packIdx: Record<string, number>;
  info: (pack: string) => PackInfo;
  collapsed: Set<string>;
  onToggle: (grp: string) => void;
  editable: boolean;
  lang: Lang;
  filters: FilterState;
  onFilters: (f: FilterState) => void;
  filterLabels: FilterLabels;
  onCell: CellHandler;
  onCommit: PackHandler;
  onReset: (pack: string) => void;
  bench?: BenchFn;
}) {
  const { groups, members, vis, totals, starts, raw, info, collapsed, editable, lang } = props;
  const benchTt = useContext(BenchTt);
  const nb = props.bench ? (benchTt ? 4 : 3) : 0;
  const cols = vis.length * (1 + nb) + nb + 6;
  const rows = [];
  for (const g of groups) {
    if (!g.shown.length) continue;
    const open = !collapsed.has(g.grp);
    const label = t(GROUP_LABEL[g.grp]);
    const target = g.all.reduce((a, p) => a + (totals[p] ?? 0), 0);
    const okN = g.all.filter((p) => info(p).check.ok).length;
    const caret = open ? '▾' : lang === 'ar' ? '◂' : '▸';
    rows.push(
      <tr class="grp" key={`g-${g.grp}`} data-testid={`group-${g.grp}`} onClick={() => props.onToggle(g.grp)}>
        <td class="s">
          <button type="button" class="grp-toggle" aria-expanded={open} aria-label={tf('dsToggleGroup', { g: label })}>
            <span class="caret" aria-hidden="true">{caret}</span>{label}
          </button>
          <span class="gsub">{tparts('dsShown', { n: ltr(`${g.shown.length} / ${g.all.length}`) })}</span>
        </td>
        <td>{fmtNum(target)}{benchTt && props.bench ? beforeTt(target, sumBench(g.all.flatMap((p) => vis.map((i) => props.bench!(p, i))))) : null}</td>
        {props.bench && <BenchCells v={target} b={sumBench(g.all.flatMap((p) => vis.map((i) => props.bench!(p, i))))} team />}
        {vis.map((i) => {
          let now = 0;
          let st = 0;
          for (const p of g.all) {
            const n = info(p).nums[i];
            now += n !== undefined && Number.isFinite(n) ? n : 0;
            st += starts[p]?.[i] ?? 0;
          }
          const d = now - st;
          return [
            <td key={i}>
              {fmtNum(now)}
              <span class={`gsub${d > 0 ? ' up' : d < 0 ? ' down' : ''}`}>
                {d === 0 ? tparts('dsHintStart', { n: ltr(fmtNum(st)) }) : signed(d)}
              </span>
              {benchTt && props.bench ? beforeTt(now, sumBench(g.all.map((p) => props.bench!(p, i)))) : null}
            </td>,
            props.bench ? <BenchCells key={`b${i}`} v={now} b={sumBench(g.all.map((p) => props.bench!(p, i)))} /> : null,
          ];
        })}
        {(() => { const rem = g.all.reduce((a, p) => a + (totals[p] ?? 0) - info(p).nums.reduce((b, n) => b + (Number.isFinite(n) ? n : 0), 0), 0); return <td class={`cd-rem${rem ? ' bad' : ''}`}><b>{rem > 0 ? '+' : ''}{fmtNum(rem)}</b></td>; })()}
        <td />
        <td class="s">
          <span class={`status ${okN === g.all.length ? 'ok' : 'bad'}`}>{tparts('dsGroupOk', { n: ltr(`${okN} / ${g.all.length}`) })}</span>
        </td>
        <td />
      </tr>,
    );
    if (!open) continue;
    for (const p of g.shown) {
      rows.push(
        <PackRow
          key={p} pack={p} idx={props.packIdx[p] ?? 0} total={totals[p] ?? 0} starts={starts[p] ?? []} raw={raw[p] ?? []}
          info={info(p)} vis={vis} members={members} editable={editable} lang={lang}
          onCell={props.onCell} onCommit={props.onCommit} onReset={props.onReset} bench={props.bench} ttOn={benchTt}
        />,
      );
    }
  }

  // Total LRB: every pack of every group, per team member (the grand total row).
  const allPacks = groups.flatMap((g) => g.all);
  if (rows.length && groups.filter((g) => g.shown.length).length > 1) {
    const target = allPacks.reduce((a, p) => a + (totals[p] ?? 0), 0);
    const rem = allPacks.reduce((a, p) => a + (totals[p] ?? 0) - info(p).nums.reduce((b, n) => b + (Number.isFinite(n) ? n : 0), 0), 0);
    rows.push(
      <tr class="grp grand" key="g-total" data-testid="group-total">
        <td class="s"><b>{tc('totalLrb')}</b></td>
        <td><b>{fmtNum(target)}</b>{benchTt && props.bench ? beforeTt(target, sumBench(allPacks.flatMap((p) => vis.map((i) => props.bench!(p, i))))) : null}</td>
        {props.bench && <BenchCells v={target} b={sumBench(allPacks.flatMap((p) => vis.map((i) => props.bench!(p, i))))} team />}
        {vis.map((i) => {
          let now = 0;
          let st = 0;
          for (const p of allPacks) {
            const n = info(p).nums[i];
            now += n !== undefined && Number.isFinite(n) ? n : 0;
            st += starts[p]?.[i] ?? 0;
          }
          const d = now - st;
          return [
            <td key={i}>
              <b>{fmtNum(now)}</b>
              <span class={`gsub${d > 0 ? ' up' : d < 0 ? ' down' : ''}`}>
                {d === 0 ? tparts('dsHintStart', { n: ltr(fmtNum(st)) }) : signed(d)}
              </span>
              {benchTt && props.bench ? beforeTt(now, sumBench(allPacks.map((p) => props.bench!(p, i)))) : null}
            </td>,
            props.bench ? <BenchCells key={`b${i}`} v={now} b={sumBench(allPacks.map((p) => props.bench!(p, i)))} /> : null,
          ];
        })}
        <td class={`cd-rem${rem ? ' bad' : ''}`}><b>{rem > 0 ? '+' : ''}{fmtNum(rem)}</b></td>
        <td /><td /><td />
      </tr>,
    );
  }

  return (
    <TableWrap>
      <table data-testid="distribution-table">
        <thead>
          <tr class="h1">
            <th class="s" scope="col">{t('dsColPack')}</th>
            <th scope="col">{t('dsColTarget')}<span class="sub">{t('dsLocked')}</span></th>
            {props.bench && <BenchHead team />}
            {vis.map((i) => [
              <th scope="col" key={i} class="mem"><span class="who">{members[i]?.title}</span><span class="sub">{members[i]?.sub}</span></th>,
              props.bench ? <BenchHead key={`b${i}`} /> : null,
            ])}
            <th scope="col" title={tc('cdRemainingHelp')}>{tc('cdRemaining')}</th>
            <th scope="col">{t('dsColMoved')}</th>
            <th class="s" scope="col">{t('dsColStatus')}</th>
            <th scope="col"><span class="visually-hidden">{t('dsColReset')}</span></th>
          </tr>
          <FilterRow
            f={props.filters} vis={vis} memberNames={members.map((m) => m.title)} labels={props.filterLabels}
            onChange={props.onFilters} extra={nb} remaining
          />
        </thead>
        <tbody>
          {rows.length ? rows : (
            <tr><td class="empty" colSpan={cols}>{t('dsNothing')}</td></tr>
          )}
        </tbody>
      </table>
    </TableWrap>
  );
}
