// Every table's scroll box, with a "Download Excel" button above it: the table as it is on screen
// (header rows, then the rows shown; typed numbers from their inputs) goes into an .xlsx.
import type { ComponentChildren } from 'preact';
import { useRef, useState } from 'preact/hooks';
import { tableSheet } from '../cycle/tableRows';
import { tc } from '../cycle/i18n';
import { useLang } from '../i18n';
import { writeXlsxStyled } from '../excel';

type Props = { class?: string; children?: ComponentChildren; [attr: string]: unknown };

/** The file name: the title of the section the table is in, else "table". */
function titleOf(box: HTMLElement): string {
  let el: HTMLElement | null = box;
  while (el) {
    const h = el.querySelector<HTMLElement>('h1, h2, h3');
    if (h && h.compareDocumentPosition(box) & Node.DOCUMENT_POSITION_FOLLOWING) return h.innerText;
    el = el.parentElement;
  }
  return 'table';
}

export function TableWrap({ class: cls, children, ...rest }: Props) {
  useLang();
  const box = useRef<HTMLDivElement>(null);
  const [busy, setBusy] = useState(false);
  async function download() {
    const table = box.current?.querySelector('table');
    if (!table) return;
    setBusy(true);
    try {
      const name = titleOf(box.current!).replace(/[^\p{L}\p{N}]+/gu, '_').replace(/^_|_$/g, '').slice(0, 60) || 'table';
      await writeXlsxStyled(`${name}_${new Date().toISOString().slice(0, 10)}.xlsx`, tableSheet(table));
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <div class="table-tools">
        <button type="button" class="btn link small" data-testid="table-download" disabled={busy} onClick={() => void download()}>⤓ {tc('tableDownload')}</button>
      </div>
      <div ref={box} class={cls ? `tablewrap ${cls}` : 'tablewrap'} {...rest}>{children}</div>
    </>
  );
}
