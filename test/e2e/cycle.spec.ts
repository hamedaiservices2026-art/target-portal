import { expect, test, type Page } from '@playwright/test';
import { readSheet } from 'read-excel-file/node';

// Smoke test of the target cycle screens (handover design): Admin opens a
// cycle, the setup page saves the rules, the reports load, a Head sees the
// approvals page and the notification bell.
const PERIOD = '2031-03';

async function signIn(page: Page, username: string, password: string, path = '/') {
  await page.goto(path);
  await page.getByLabel('Username').fill(username);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
}

test('admin opens a cycle, saves the rules, and reads the reports', async ({ page }) => {
  await signIn(page, 'admin', 'admin-pass-123', `/admin/cycle/ops/${PERIOD}`);
  await expect(page.getByTestId('admin-cycle')).toBeVisible();
  await expect(page.getByText('0 of 6 steps done')).toBeVisible();
  await page.getByRole('button', { name: 'Open the cycle' }).click();
  await expect(page.getByText('1 of 6 steps done')).toBeVisible();
  await expect(page.getByTestId('step-6')).toBeVisible();
  await expect(page.getByTestId('cd-status')).toHaveText('With Admin');

  await page.getByRole('tab', { name: 'Send to Heads' }).click();
  await expect(page.getByTestId('head-row').first()).toBeVisible();

  await page.getByRole('link', { name: 'Cycle setup' }).click();
  await expect(page.getByTestId('cycle-setup')).toBeVisible();
  await page.getByLabel('Manager threshold %').fill('5');
  await page.getByRole('button', { name: 'Save' }).first().click();
  await expect(page.getByRole('status').first()).toContainText('Saved');
  await expect(page.getByTestId('dept-setup').first()).toBeVisible();
  // Threshold exceptions: Heads, managers and supervisors can be picked.
  await page.getByRole('button', { name: 'Add exception' }).click();
  await expect(page.getByTestId('exc-name').last().locator('optgroup[label="Supervisors"]')).toHaveCount(1);
  await page.getByRole('button', { name: 'Remove' }).last().click();
  // Target emails: on by default, can be turned off and on.
  const mail = page.getByTestId('mail-form');
  await expect(mail.getByTestId('mail-on')).toBeChecked();
  await mail.getByTestId('mail-on').click();
  await expect(mail.getByTestId('mail-on')).not.toBeChecked();
  await mail.getByTestId('mail-on').click();
  await expect(mail.getByTestId('mail-on')).toBeChecked();
  // The mail server: saved without showing the password again, then removed.
  await mail.getByTestId('smtp-host').fill('mail.example.com');
  await mail.getByTestId('smtp-address').fill('targets@example.com');
  await expect(mail.getByTestId('smtp-save')).toBeDisabled();
  await mail.getByTestId('smtp-password').fill('mailbox-pw');
  await mail.getByTestId('smtp-save').click();
  await expect(mail.getByRole('status')).toContainText('Mail server saved');
  await expect(mail.getByTestId('smtp-password')).toHaveValue('');
  await expect(mail).toContainText('The mail service is set up.');
  await mail.getByTestId('smtp-remove').click();
  await mail.locator('.confirm').getByRole('button').first().click();
  await expect(mail).toContainText('The mail service is not set up yet');
  // The admins' confirmation: more than one address, a wrong one is refused.
  const copy = page.getByTestId('mail-copy');
  await copy.getByTestId('copy-emails').fill('one@example.com, wrong');
  await copy.getByTestId('copy-save').click();
  await expect(copy.getByRole('alert')).toBeVisible();
  await copy.getByTestId('copy-emails').fill('one@example.com, two@example.com');
  await copy.getByTestId('copy-save').click();
  await expect(copy.getByRole('status')).toContainText('2 addresses');
  await expect(copy.getByTestId('copy-save')).toBeDisabled();
  // The targets to everyone: the list first, with who has no email address; sending needs a mail service.
  await page.getByTestId('tm-open').click();
  const everyone = page.getByTestId('tm-form');
  await expect(everyone.getByTestId('tm-table').locator('tbody tr').first()).toBeVisible();
  await expect(everyone.getByTestId('tm-no-mail')).toBeVisible();
  await expect(everyone.getByTestId('tm-send')).toBeDisabled();
  // The company name and logo of the approval template.
  const brand = page.getByTestId('brand-form');
  await brand.getByTestId('brand-company').fill('Test Company');
  await brand.getByTestId('brand-logo').setInputFiles({ name: 'logo.png', mimeType: 'image/png', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64') });
  await expect(brand.getByRole('img', { name: 'Logo' })).toBeVisible();
  await brand.getByTestId('brand-save').click();
  await expect(page.getByRole('status').filter({ hasText: 'Saved' }).last()).toBeVisible();

  await page.goto(`/reports/ops/${PERIOD}`);
  await expect(page.getByTestId('reports')).toBeVisible();
  await page.getByRole('tab', { name: 'Workflow' }).click();
  await expect(page.getByText('Cycle opened')).toBeVisible();
  await page.getByRole('tab', { name: 'Summary' }).click();
  await expect(page.getByText('There is no department target for this month yet.')).toBeVisible();
  // The CD dashboard filters by category, pack or commission category.
  await page.getByRole('tab', { name: 'CD dashboard' }).click();
  await page.getByTestId('cdd-by').selectOption('comm');
  await expect(page.getByTestId('cdd-cat').locator('option').filter({ hasText: 'Not mapped' })).toHaveCount(1);
});

test('a Head sees the approvals page and the bell', async ({ page }) => {
  await signIn(page, 'head1', 'manager-pass-123');
  await expect(page.getByTestId('bell')).toBeVisible();
  await page.getByRole('link', { name: 'Approvals' }).click();
  await expect(page.getByTestId('approve-page')).toBeVisible();
  await expect(page.getByText('Nothing is waiting for your approval.')).toBeVisible();
  // Not a Commercial Director: the CD page is not allowed.
  await page.goto(`/cd/ops/${PERIOD}`);
  await expect(page.getByTestId('cd-page')).toHaveCount(0);
});

test('the whole cycle: CD splits and submits, Admin calculates and sends, the Head approves', async ({ page, browser }, testInfo) => {
  test.setTimeout(120_000);
  const P = '2031-06';
  await signIn(page, 'admin', 'admin-pass-123', `/admin/cycle/ops/${P}`);
  await expect(page.getByTestId('admin-cycle')).toBeVisible();
  const api = async (method: 'post' | 'put' | 'get', path: string, data?: unknown) => {
    const res = await page.request[method](`/api${path}`, data === undefined ? undefined : { data });
    expect(res.ok(), `${path}: ${await res.text()}`).toBe(true);
    return res.json();
  };
  const { departments } = await api('get', '/admin/departments') as { departments: { id: number; code: string }[] };
  const tt = departments.find((d) => d.code === 'TT')!;
  const { users } = await api('get', '/admin/users') as { users: { id: number; username: string }[] };
  const head = users.find((u) => u.username === 'head1')!;
  await api('put', `/admin/departments/${tt.id}/workspace`, { workspace: 'ops' });
  await api('put', `/admin/departments/${tt.id}/channels`, { channels: [{ channel: 'Presell – TT', grp: 'TT' }] });
  await api('put', `/admin/users/${head.id}/cd`, { cd: ['ops'] });
  await api('put', `/admin/cycle/ops/${P}/settings`, {});
  // Sales of the three months before: one route, two packs.
  const rows = ['2031-03', '2031-04', '2031-05'].map((month) => ({ month, routeCode: '314023', values: { CSD_CANS150: 30, AquafinA_330: 10 } }));
  await api('post', '/admin/data/ops/routes', { kind: 'sales', rows });
  await page.reload();

  // Step 8: the starting New Target is the 3-month average; send it.
  await page.getByRole('button', { name: 'Work out the New Target' }).click();
  await expect(page.getByText('average sales of the last 3 months')).toBeVisible();
  await page.getByRole('button', { name: 'Send to the Commercial Director' }).click();
  await expect(page.getByTestId('cd-status')).toHaveText('With the Commercial Director');

  // The CD (head1 here) approves the New Target (the split by department is
  // made on approval), checks the department tab and returns it to Admin.
  const cdCtx = await browser.newContext();
  const cd = await cdCtx.newPage();
  await signIn(cd, 'head1', 'manager-pass-123', `/cd/ops/${P}`);
  await expect(cd.getByTestId('cd-page')).toBeVisible();
  await expect(cd.getByTestId('submit-reason')).toContainText('the New Target is not approved');
  // Step 1: the target by category, then on to the target by pack.
  await expect(cd.getByTestId('step-cat-table')).toContainText('Total CSD');
  await cd.getByTestId('step-cat-next').click();
  await expect(cd.getByTestId('gm-table')).toContainText('CSD_CANS150');
  // Nothing changed yet: back to the uploaded target has nothing to do.
  await expect(cd.getByTestId('reset-to-uploaded')).toBeDisabled();
  await cd.getByTestId('approve-nt').click();
  await expect(cd.getByTestId('dept-table')).toContainText('CSD_CANS150');
  await cd.getByTestId('month-drop').first().locator('summary').first().click();
  await expect(cd.getByTestId('month-picker')).toBeVisible();
  await cd.keyboard.press('Escape');
  await expect(cd.getByTestId('month-picker')).toBeHidden();
  // No Key Account button on the CD screen.
  await expect(cd.getByRole('button', { name: 'Key Accounts' })).toHaveCount(0);
  // The CD changes a cell: only the cell changes, the pack's New Target stays and the Remaining shows the gap
  // (no submit until it is 0); the CSD target typed in the category table closes it.
  const cell = cd.getByLabel('CSD_CANS150 Presell – TT');
  await cd.getByTestId('cd-dist-cat').check();
  await cd.getByTestId('cd-nt-open').check();
  const csdTarget = cd.getByTestId('cd-by-category').getByLabel('CSD Target', { exact: true });
  const raise = async (n: string) => {
    await cell.fill(n);
    await cell.press('Tab');
    await csdTarget.fill(n);
    await csdTarget.press('Tab');
  };
  await cell.fill('500');
  await cell.press('Tab');
  await expect(cd.getByTestId('pack-rem-CSD_CANS150')).toHaveText('-470');
  await expect(cd.getByTestId('submit-reason')).toContainText("don't add up");
  await csdTarget.fill('500');
  await csdTarget.press('Tab');
  await expect(cd.getByTestId('pack-rem-CSD_CANS150')).toHaveText('0');
  await expect(cell).toHaveValue(/^500$/);
  await expect(cd.getByTestId('submit-reason')).toHaveCount(0);
  await expect(cd.getByTestId('split-formula')).toContainText('Formula:');
  // Shift cases of a pack between departments: the total stays (one channel here: nothing to shift to).
  await expect(cd.getByTestId('cd-pack-shift')).toBeVisible();
  await expect(cd.getByTestId('shift-apply')).toBeDisabled();
  // Uplift: +10% on every category (500 + 10 cases -> 561, kept per pack).
  await cd.getByTestId('uplift-pct').fill('10');
  await cd.getByTestId('uplift-apply').click();
  await expect(cell).toHaveValue(/550/);
  // Reset uplift undoes it; Reset on a category goes back to the split as last saved (here: as first made).
  await cd.getByTestId('uplift-reset').click();
  await expect(cell).toHaveValue(/^500$/);
  await expect(cd.getByTestId('uplift-reset')).toBeDisabled();
  await cd.getByTestId('cat-reset-CSD').click();
  await expect(cell).toHaveValue(/^30$/);
  // The Total row of all categories.
  await expect(cd.getByTestId('cd-by-category').locator('tr.cd-cat-total')).toContainText('Total');
  // Reset all categories: a typed Total CSD stays and is split again by sales; Reset on the category drops it,
  // and every pack is back to the uploaded target.
  await raise('500');
  await expect(cd.getByTestId('reset-all-cat')).toBeEnabled();
  await cell.fill('400');
  await cell.press('Tab');
  await cd.getByTestId('reset-all-cat').click();
  await expect(csdTarget).toHaveValue(/^500$/);
  await expect(cell).toHaveValue(/^500$/);
  await cd.getByTestId('cat-reset-CSD').click();
  await expect(cell).toHaveValue(/^30$/);
  await expect(cd.getByTestId('reset-all-cat')).toBeDisabled();
  // A change of the split by department only (the target stays): Reset all categories undoes it too.
  await cell.fill('500');
  await cell.press('Tab');
  await expect(cd.getByTestId('reset-all-cat')).toBeEnabled();
  await cd.getByTestId('reset-all-cat').click();
  await expect(cell).toHaveValue(/^30$/);
  await expect(cd.getByTestId('pack-rem-CSD_CANS150')).toHaveText('0');
  await raise('500');
  await cd.getByTestId('uplift-pct').fill('10');
  await cd.getByTestId('uplift-apply').click();
  await expect(cell).toHaveValue(/550/);
  // Saved, then changed: Reset on the category goes back to the saved numbers.
  await cd.getByRole('button', { name: 'Save', exact: true }).first().click();
  await expect(cd.getByRole('status').filter({ hasText: 'Saved.' })).toBeVisible();
  await cell.fill('700');
  await cell.press('Tab');
  await cd.getByTestId('cat-reset-CSD').click();
  await expect(cell).toHaveValue(/550/);
  // The CD uploads their own split by pack and department: it becomes the split and the pack totals.
  const aqua = await cd.getByLabel('AquafinA_330 Presell – TT').inputValue();
  const { default: writeXlsxFile } = await import('write-excel-file/node');
  const up = testInfo.outputPath('cd-split.xlsx');
  await (await import('node:fs/promises')).mkdir(testInfo.outputPath(), { recursive: true });
  await writeXlsxFile([[{ value: 'Pack' }, { value: 'Presell – TT' }], [{ value: 'CSD_CANS150' }, { value: 551 }], [{ value: 'AquafinA_330' }, { value: Number(aqua.replace(/,/g, '')) }]]).toFile(up);
  await cd.getByTestId('cd-upload-file').setInputFiles(up);
  await expect(cd.getByTestId('cd-upload-checks')).toContainText('Uploaded: 2 packs');
  await expect(cell).toHaveValue(/551/);
  await expect(cd.getByTestId('pack-rem-CSD_CANS150')).toHaveText('0');
  await expect(csdTarget).toHaveValue(/551/);
  await raise('550');
  // A Head's category total typed stays when a pack changes below: the variance shows; Save and split by pack
  // spreads the total typed over its packs again (and saves).
  const catTable = cd.getByTestId('cd-by-category');
  const csdHead = catTable.getByRole('textbox', { name: /^CSD (?!Target)/ }).first();
  await csdHead.fill('560');
  await csdHead.press('Tab');
  await expect(cell).toHaveValue(/^560$/);
  await cell.fill('600');
  await cell.press('Tab');
  await expect(csdHead).toHaveValue(/^560$/);
  await expect(catTable).toContainText('-40 in packs');
  await cd.getByTestId('cd-save-split').click();
  await expect(cd.getByRole('status').filter({ hasText: 'Saved.' })).toBeVisible();
  await expect(cell).toHaveValue(/^560$/);
  await expect(catTable).not.toContainText('in packs');
  await raise('550');
  await expect(cd.getByTestId('split-method-dept')).toHaveValue('mix');
  // Avg sales / PAGO / YAGO columns can be hidden and shown again.
  await expect(catTable.getByRole('columnheader', { name: 'PAGO' }).first()).toBeVisible();
  await cd.getByTestId('cd-cat-bench').uncheck();
  await expect(catTable.getByRole('columnheader', { name: 'PAGO' })).toHaveCount(0);
  await cd.getByTestId('cd-cat-bench').check();
  await expect(catTable.getByRole('columnheader', { name: 'PAGO' }).first()).toBeVisible();
  await cd.getByRole('tab', { name: 'vs PAGO sales' }).click();
  await expect(cd.getByTestId('head-sales-cat')).toContainText('CSD');
  // vs PAGO: in % (default) or the PAGO sales themselves.
  await expect(cd.getByTestId('cd-view-pct')).toBeChecked();
  await cd.getByTestId('cd-view-abs').check();
  await expect(cd.getByTestId('dept-table')).toBeVisible();
  await cd.getByRole('button', { name: 'Approve and return to Admin' }).first().click();
  await expect(cd.getByTestId('cd-status')).toHaveText('Submitted by the Commercial Director');
  // After the approval: the approval template for signing.
  await expect(cd.getByTestId('approval-banner')).toBeVisible();
  // PAGO is not closed yet: the forecast closing (sales by day x remaining days) is offered before the download.
  await expect(cd.getByTestId('pago-forecast')).toBeVisible();
  await cd.getByTestId('pago-fc-on').check();
  await cd.getByTestId('pago-fc-done').fill('21');
  await cd.getByTestId('pago-fc-left').fill('4');
  await expect(cd.getByTestId('pago-fc-table')).toBeVisible();
  const [dl] = await Promise.all([cd.waitForEvent('download'), cd.getByTestId('approval-download-banner').click().then(() => cd.getByTestId('approval-download-banner-cases').click())]);
  const xlsx = testInfo.outputPath('approval.xlsx');
  await dl.saveAs(xlsx);
  const sheets = await readSheet(xlsx, 'By Manager').then(() => true).catch(() => false);
  expect(sheets).toBe(true);
  const s1 = await readSheet(xlsx, 'June');
  expect(s1.flat()).toContain('TARGET vs YAGO');
  expect(s1.flat()).toContain('CSD_CANS150');
  expect(s1.flat()).toContain('Test Company');
  expect(s1.flat()).toContain('June 2031 Target');
  // With the admin's own template: the download fills it (same file, the numbers written in).
  const { strFromU8, strToU8, unzipSync, zipSync } = await import('fflate');
  const tplZip = zipSync({
    '[Content_Types].xml': strToU8('<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>'),
    '_rels/.rels': strToU8('<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>'),
    'xl/workbook.xml': strToU8('<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="November" sheetId="1" r:id="rId1"/></sheets></workbook>'),
    'xl/_rels/workbook.xml.rels': strToU8('<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>'),
    'xl/worksheets/sheet1.xml': strToU8('<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="B1" t="inlineStr"><is><t>Pack</t></is></c><c r="C1" t="inlineStr"><is><t>TARGET</t></is></c></row><row r="2"><c r="B2" t="inlineStr"><is><t>CSD_CANS150</t></is></c><c r="C2"><v>1</v></c></row></sheetData></worksheet>'),
  });
  const put = await cd.request.put('/api/admin/approval-template', { data: { name: 'mine.xlsx', data: Buffer.from(tplZip).toString('base64') } });
  expect(put.status()).toBe(403); // the CD can't set it; the admin can
  const putA = await page.request.put('/api/admin/approval-template', { data: { name: 'mine.xlsx', data: Buffer.from(tplZip).toString('base64') } });
  expect(putA.ok()).toBe(true);
  const [dl2] = await Promise.all([cd.waitForEvent('download'), cd.getByTestId('approval-download-banner').click().then(() => cd.getByTestId('approval-download-banner-cases').click())]);
  expect(dl2.suggestedFilename()).toBe(`Target_For_Approval_${P}.xlsx`);
  const filled = unzipSync(new Uint8Array(await (await import('node:fs/promises')).readFile(await dl2.path())));
  expect(strFromU8(filled['xl/workbook.xml']!)).toContain('name="June"');
  expect(strFromU8(filled['xl/worksheets/sheet1.xml']!)).toContain('<c r="C2"><v>550</v></c>');
  // In 8oz: the same template with every pack times its 8oz rate.
  const oz = await page.request.put('/api/admin/oz8', { data: { rates: { CSD_CANS150: 2 } } });
  expect(oz.ok()).toBe(true);
  await cd.reload();
  await cd.getByTestId('approval-download-banner').click();
  const [dl3] = await Promise.all([cd.waitForEvent('download'), cd.getByTestId('approval-download-banner-8oz').click()]);
  expect(dl3.suggestedFilename()).toBe(`Target_For_Approval_${P}_8oz.xlsx`);
  const filled8 = unzipSync(new Uint8Array(await (await import('node:fs/promises')).readFile(await dl3.path())));
  expect(strFromU8(filled8['xl/worksheets/sheet1.xml']!)).toContain('<c r="C2"><v>1100</v></c>');
  await page.request.put('/api/admin/oz8', { data: { rates: {} } });
  await page.request.put('/api/admin/approval-template', { data: { data: null } });

  // Admin calculates the route targets, applies them and sends to the Head.
  await page.reload();
  await page.getByRole('tab', { name: 'Target calculator' }).click();
  // Upload instead of the system calculation: the admin's MTFL file, checked against the department target.
  await page.getByTestId('src-upload').check();
  const { default: writeX } = await import('write-excel-file/node');
  const mtfl = await (writeX as unknown as (d: unknown) => { toBuffer: () => Promise<Buffer> })([
    ['Creation Date:', null], ['Period (YYYYMM)', 'Delivery System', 'Route Code', 'Salesman ID', 'Sales Target Category', 'Cases', 'Amount', 'Format'],
    [P, 'Presell – TT', 314023, 42464, 'CSD_CANS150', 10, null, 'Small'], [P, 'Presell – TT', 314023, 42464, 'AquafinA_330', 5, null, 'Small'],
  ].map((r) => r.map((value) => (value === null ? null : { value })))).toBuffer();
  await page.getByTestId('route-upload-file').setInputFiles({ name: 'MTFL_Targets.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: mtfl });
  await expect(page.getByTestId('route-upload-check')).toContainText('Under by');
  await page.getByTestId('apply-upload').click();
  await expect(page.getByTestId('calc-applied')).toContainText(/Applied for \d+ Heads/);
  await page.getByTestId('src-system').check();
  // The calculator opens on the targets applied (here the uploaded file); Recalculate starts a new calculation.
  await expect(page.getByTestId('calc-saved')).toBeVisible();
  await expect(page.getByTestId('apply-calc')).toHaveCount(0);
  await page.getByTestId('calc-run').click();
  await expect(page.getByTestId('calc-saved')).toHaveCount(0);
  // All departments: every Head's tree in one table (one Excel download with every route).
  const one = await page.getByTestId('contribution-cat').locator('tbody tr').count();
  await page.getByTestId('calc-dept').selectOption('all');
  expect(await page.getByTestId('contribution-cat').locator('tbody tr').count()).toBeGreaterThanOrEqual(one);
  await expect(page.getByText('Matches').first()).toBeVisible();
  // The export is the MTFL file.
  const [dlM] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Export target (MTFL)' }).click()]);
  expect(dlM.suggestedFilename()).toBe(`MTFL_Targets_${P}.xlsx`);
  const mt = await readSheet(await dlM.path(), 'Sheet1');
  expect(mt[0]![0]).toBe('Creation Date:');
  expect(mt[1]).toEqual(['Period (YYYYMM)', 'Delivery System', 'Route Code', 'Salesman ID', 'Sales Target Category', 'Cases', 'Amount', 'Format']);
  expect(mt[2]![0]).toBe(P);
  await page.getByTestId('apply-calc').click();
  await expect(page.getByTestId('calc-applied')).toContainText(/Applied for \d+ Heads/);
  await page.getByRole('tab', { name: 'Workflow' }).click();
  await expect(page.getByTestId('wf-head').filter({ hasText: 'Head TT' })).toBeVisible();
  await page.getByRole('tab', { name: 'Send to Heads' }).click();
  const row = page.getByTestId('head-row').filter({ hasText: 'Head TT' });
  await row.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(row).toContainText('Waiting for approval');

  // The Head reviews and distributes first (the turn is open), then approves: the split goes to the managers.
  await cd.goto('/approve');
  const item = cd.getByTestId('approval').filter({ hasText: P });
  await expect(item).toContainText('561');
  await expect(item.getByTestId('head-summary')).toBeVisible();
  await expect(item.getByTestId('review-distribute')).toBeVisible();
  await item.getByRole('button', { name: 'Approve and send to managers' }).click();
  await expect(item).toContainText('Approved');
  await cd.getByTestId('bell').click();
  await expect(cd.getByRole('dialog', { name: 'Notifications' })).toContainText(P);
  // Admin adds cases to the department already with its team.
  await page.goto(`/admin/cycle/ops/${P}`);
  await page.getByRole('tab', { name: 'Send to Heads' }).click();
  const hr = page.getByTestId('head-row').filter({ hasText: 'Head TT' });
  await hr.getByTestId('ac-open').click();
  const acIn = page.getByTestId('add-cases').getByTestId('ac-input').first();
  await expect(acIn).not.toHaveValue('');
  const was = Number(await acIn.inputValue());
  await acIn.fill(String(was + 7));
  await expect(page.getByTestId('add-cases').getByTestId('ac-diff').first()).toHaveText('+7');
  await page.getByTestId('ac-add').click();
  await page.getByTestId('ac-confirm').click();
  await expect(page.getByTestId('ac-done')).toContainText('by +7 cases');
  // The variance table: sent vs after the split, by level and by category, pack or commission category.
  await page.goto(`/admin/cycle/ops/${P}?tab=routes`);
  const tv = page.getByTestId('tv-table');
  await expect(tv).toBeVisible();
  await expect(tv.getByTestId('tv-row').first()).toBeVisible();
  await page.getByRole('tab', { name: 'Department' }).click();
  await page.getByTestId('tv-by').selectOption('cat');
  await expect(tv.getByTestId('tv-row').filter({ hasText: 'CSD' }).first()).toBeVisible();
  await page.getByTestId('tv-by').selectOption('comm');
  await expect(tv.getByTestId('tv-row').first()).toBeVisible();
  // Compared with what the manager handed down, with a total per team.
  await page.getByTestId('tv-by').selectOption('total');
  await page.locator('section.cy-section').filter({ has: tv }).getByRole('tab', { name: 'Manager', exact: true }).click();
  await page.getByTestId('tv-cmp').selectOption('parent');
  await expect(tv.locator('thead')).toContainText('From manager');
  await expect(tv.getByTestId('tv-subtotal').first()).toBeVisible();
  // A team with no supervisors still counts at the Supervisor level, so every level has the same total.
  const totalAt = async () => (await tv.locator('tfoot td').nth(2).innerText()).trim();
  const managerTotal = await totalAt();
  await page.locator('section.cy-section').filter({ has: tv }).getByRole('tab', { name: 'Supervisor', exact: true }).click();
  await expect(tv.getByTestId('tv-row').filter({ hasText: 'Routes directly under' }).first()).toBeVisible();
  expect(await totalAt()).toBe(managerTotal);
  // Final target by group: the groups uploaded (one row per route and pack; Tellsell leaves AquafinA_330 out), saved,
  // then the download adds the final route targets up per group and pack.
  await expect(page.getByTestId('rg-empty')).toBeVisible();
  // The empty template lists this month's routes under the upload's columns.
  const [tdl] = await Promise.all([page.waitForEvent('download'), page.getByTestId('rg-template').click()]);
  const tfile = testInfo.outputPath('groups-template.xlsx');
  await tdl.saveAs(tfile);
  const gtpl = await readSheet(tfile, 'SalesTarget_Groups');
  expect(gtpl[0]).toEqual(['Delivery System', 'Route Code', 'Format', 'City', 'Tellsell']);
  expect(gtpl.slice(1).map((r) => String(r[1]))).toContain('314023');
  const { default: writeG } = await import('write-excel-file/node');
  const gx = await (writeG as unknown as (d: unknown) => { toBuffer: () => Promise<Buffer> })([
    ['Delivery System', 'Route Code', 'City', 'Tellsell', 'Sales Target Category', 'Cases', 'Format'],
    ['Presell – TT', 314023, 'G_CITY', 'G_TS', 'CSD_CANS150', 1, 'Small'], ['Presell – TT', 314023, 'G_CITY', null, 'AquafinA_330', 1, 'Small'],
  ].map((r) => r.map((value) => (value === null ? null : { value })))).toBuffer();
  await page.getByTestId('rg-file').setInputFiles({ name: 'groups.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: gx });
  await page.getByTestId('rg-save').click();
  await expect(page.getByTestId('rg-save')).toHaveCount(0);
  await expect(page.getByTestId('rg-summary')).toContainText('G_TS');
  const [gdl] = await Promise.all([page.waitForEvent('download'), page.getByTestId('rg-download').click()]);
  const gfile = testInfo.outputPath('groups-total.xlsx');
  await gdl.saveAs(gfile);
  const gt = await readSheet(gfile, 'Total');
  expect(gt[0]).toEqual(['PROPOSED ICM USER GROUP', 'Sales Target Category', 'SumCases']);
  const keys = gt.slice(1).map((r) => `${r[0]}|${r[1]}`);
  expect(keys).toContain('G_CITY|CSD_CANS150');
  expect(keys).toContain('G_TS|CSD_CANS150');
  expect(keys).not.toContain('G_TS|AquafinA_330');
  await expect(page.getByTestId('rg-month-copy')).toBeVisible();
  // By group: a new City group, the route moved into it (it was in G_CITY), saved.
  await page.getByTestId('rg-edit').click();
  await page.getByTestId('rg-type-City').click();
  await page.getByTestId('rg-new-group').fill('G_NEW');
  await page.getByTestId('rg-add-group').click();
  await expect(page.getByTestId('rg-group-routes')).toContainText('No routes yet');
  await page.getByTestId('rg-only-free').uncheck();
  await page.getByTestId('rg-pick-314023').check();
  await page.getByTestId('rg-assign').click();
  await expect(page.getByTestId('rg-group-routes')).toContainText('314023');
  await page.getByTestId('rg-save').click();
  await expect(page.getByTestId('rg-save')).toHaveCount(0);
  await expect(page.getByTestId('rg-summary')).toContainText('G_NEW');
  await expect(page.getByTestId('rg-summary')).not.toContainText('G_CITY');
  // Delete a group, then edit a route in the table view.
  await page.getByTestId('rg-edit').click();
  await page.getByTestId('rg-type-City').click();
  await page.getByTestId('rg-del-group-G_NEW').click();
  await expect(page.getByTestId('rg-group-G_NEW')).toHaveCount(0);
  await page.getByTestId('rg-view-route').click();
  // By route: tick routes and set a group for all of them, or pick the group in a route's cell.
  await page.getByTestId('rg-sel-314023').check();
  await page.getByTestId('rg-bulk-type').selectOption('Tellsell');
  await page.getByTestId('rg-bulk-group').fill('G_BULK');
  await page.getByTestId('rg-bulk-set').click();
  await expect(page.getByTestId('rg-cell-314023-Tellsell')).toHaveValue('G_BULK');
  await page.getByTestId('rg-cell-314023-Tellsell').selectOption('');
  await expect(page.getByTestId('rg-cell-314023-Tellsell')).toHaveValue('');
  await page.getByTestId('rg-route-314023').fill('314099');
  await page.getByTestId('rg-route-314023').blur();
  await expect(page.getByTestId('rg-route-314099')).toBeVisible();
  await page.getByTestId('rg-del-314099').click();
  await expect(page.getByTestId('rg-route-314099')).toHaveCount(0);
  // The route has a target and no group now: it is listed as new, with a group to pick under each header.
  await expect(page.getByTestId('rg-new-routes')).toContainText('314023');
  // The commission headers list (headers in a row, their groups under them): the routes keep their groups.
  const hx = await (writeG as unknown as (d: unknown) => { toBuffer: () => Promise<Buffer> })([
    ['City', null, 'Managers Format'], ['C_DAMMAM', null, 'M_LF'], ['C_HASSA', null, 'M_SF'],
  ].map((r) => r.map((value) => (value === null ? null : { value })))).toBuffer();
  await page.getByTestId('rg-file').setInputFiles({ name: 'headers.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: hx });
  await expect(page.getByText(/2 commission headers with 4 groups/)).toBeVisible();
  await page.getByTestId('rg-new-314023-City').selectOption('C_HASSA');
  await page.getByTestId('rg-new-314023-Managers Format').selectOption('M_LF');
  await expect(page.getByTestId('rg-new-routes')).toContainText('314023');
  await page.getByTestId('rg-view-group').click();
  await page.getByTestId('rg-type-City').click();
  await expect(page.getByTestId('rg-group-C_DAMMAM')).toBeVisible();
  await page.getByTestId('rg-group-C_DAMMAM').click();
  await page.getByTestId('rg-only-free').uncheck();
  await page.getByTestId('rg-pick-314023').check();
  await page.getByTestId('rg-assign').click();
  await expect(page.getByTestId('rg-group-routes')).toContainText('314023');
  await page.getByTestId('rg-save').click();
  await expect(page.getByTestId('rg-save')).toHaveCount(0);
  await expect(page.getByTestId('rg-summary')).toContainText('C_DAMMAM');
  await expect(page.getByTestId('rg-summary')).toContainText('M_LF');
  await expect(page.getByTestId('rg-no-group')).toHaveCount(0);
  // A headers list with a new header: it has no routes yet, so the page asks to assign them.
  const hx2 = await (writeG as unknown as (d: unknown) => { toBuffer: () => Promise<Buffer> })([
    ['City', 'Managers Format', 'Logistic'], ['C_DAMMAM', 'M_LF', 'L_ONE'], ['C_HASSA', 'M_SF', null],
  ].map((r) => r.map((value) => (value === null ? null : { value })))).toBuffer();
  await page.getByTestId('rg-file').setInputFiles({ name: 'headers2.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: hx2 });
  await expect(page.getByTestId('rg-new-headers')).toContainText('Logistic');
  await page.getByTestId('rg-go-Logistic').click();
  await page.getByTestId('rg-group-L_ONE').click();
  await page.getByTestId('rg-pick-314023').check();
  await page.getByTestId('rg-assign').click();
  await expect(page.getByTestId('rg-group-routes')).toContainText('314023');
  await expect(page.getByTestId('rg-new-headers')).toHaveCount(0);
  await page.getByTestId('rg-save').click();
  await expect(page.getByTestId('rg-save')).toHaveCount(0);
  await expect(page.getByTestId('rg-summary')).toContainText('L_ONE');
  // Shift: Admin sends the split back to the CD after the send to the Heads; the CD lands on the split by department.
  await page.goto(`/admin/cycle/ops/${P}`);
  await page.getByTestId('shift-to-cd').click();
  await page.getByRole('button', { name: 'Send to CD to shift cases' }).last().click();
  await expect(page.getByTestId('shift-with-cd')).toBeVisible();
  await cd.goto(`/cd/ops/${P}`);
  await expect(cd.getByTestId('cd-shift')).toBeVisible();
  await expect(cd.getByTestId('dept-table')).toBeVisible();
  // A page the person cannot open sends them to their own first page.
  await cd.goto('/admin/cycle');
  await expect(cd).toHaveURL(/\/cd$/);
  await cdCtx.close();
});

test('admin sets the department columns of the CD screen', async ({ page }) => {
  await signIn(page, 'admin', 'admin-pass-123', `/admin/cycle/ops/2031-08`);
  await page.getByRole('button', { name: 'Open the cycle' }).click();
  const step = page.getByTestId('dept-columns');
  await expect(step).toBeVisible();
  // Only the channels in use are listed: a column is added by name.
  for (const c of ['TT DMM', 'TT Outer']) { await step.getByTestId('dc-new-col').fill(c); await step.getByTestId('dc-add-col').click(); }
  const row = step.locator('tbody tr').first();
  await row.getByRole('checkbox', { name: /TT Outer$/ }).check();
  await row.getByRole('checkbox', { name: /TT DMM$/ }).check();
  await step.getByTestId('dc-save').click();
  await expect(step.getByRole('status')).toContainText('Saved');
  await expect(step.getByTestId('dc-order')).toContainText(/TT DMM · TT Outer · .*Total TT/);
  // Before sending to the CD the missing steps are named.
  await expect(page.getByTestId('send-missing')).toContainText('1. AOP');
  // Revert the month to the beginning.
  await page.getByTestId('revert').click();
  await page.getByRole('button', { name: 'Revert the target' }).last().click();
  await expect(page.getByTestId('revert-done')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Open the cycle' })).toBeVisible();
});
