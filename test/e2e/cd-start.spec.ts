import { expect, test, type Page } from '@playwright/test';
async function signIn(page: Page, username: string, password: string, path = '/') {
  await page.goto(path);
  await page.getByLabel('Username').fill(username);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
}
// The CD opens a month Admin has not sent, types the target by category, then goes on to the target by pack.
test('the CD starts the target, types it by category and moves on to the target by pack', async ({ page, browser }) => {
  test.setTimeout(120_000);
  const P = '2032-11';
  await signIn(page, 'admin', 'admin-pass-123', '/admin/users');
  await expect(page.getByLabel('Username')).toHaveCount(0);
  const api = async (method: 'post' | 'put' | 'get', path: string, data?: unknown) => {
    const res = await page.request[method](`/api${path}`, data === undefined ? undefined : { data });
    expect(res.ok(), `${path}: ${await res.text()}`).toBe(true);
    return res.json();
  };
  const { users } = await api('get', '/admin/users') as { users: { id: number; username: string }[] };
  const head = users.find((u) => u.username === 'head1')!;
  await api('put', `/admin/users/${head.id}/cd`, { cd: ['ops'] });
  const rows = ['2032-08', '2032-09', '2032-10'].map((month) => ({ month, routeCode: '314023', values: { CSD_CANS150: 30, CSD_CANS330: 70, AquafinA_330: 10 } }));
  await api('post', '/admin/data/ops/routes', { kind: 'sales', rows: [...rows, { month: '2032-07', routeCode: '314023', values: { CSD_CANS150: 100 } }] });
  await api('put', '/admin/oz8', { rates: { CSD_CANS150: 0.7925, CSD_CANS330: 1.3949 } });
  const cdCtx = await browser.newContext();
  const cd = await cdCtx.newPage();
  await cd.setViewportSize({ width: 1500, height: 1000 });
  await signIn(cd, 'head1', 'manager-pass-123', `/cd/ops/${P}`);
  await cd.getByTestId('cd-start-empty').check();
  await cd.getByTestId('cd-start-btn').click();
  await expect(cd.getByTestId('cd-status')).toHaveText('With the Commercial Director');
  const table = cd.getByTestId('step-cat-table');
  await expect(table).toContainText('Total CSD');
  await cd.waitForLoadState('networkidle');
  // Total CSD typed: spread over its packs by their average sales (30 : 70).
  const csd = table.getByLabel('CSD New Target', { exact: true });
  await csd.fill('1000');
  await csd.press('Tab');
  await expect(csd).toHaveValue(/1,?000/);
  await expect(cd.getByTestId('step-left-CSD')).toHaveCount(0);
  await expect(cd.getByTestId('step-of-CSD')).toContainText('%');
  // A sub row changed by hand: Total CSD stays 1,000 and the cases over it show.
  const sub = table.getByLabel(/^CSD\/.+ New Target$/).first();
  await expect(sub).not.toHaveValue(/^0?$/);
  const was = Number((await sub.inputValue()).replace(/[^0-9.-]/g, ''));
  await sub.fill(String(was + 50));
  await sub.press('Tab');
  await expect(csd).toHaveValue(/1,?000/);
  await expect(cd.getByTestId('step-left-CSD')).toContainText('50 cases over the total');
  // Undo and redo the change.
  await cd.getByTestId('cd-undo').click();
  await expect(cd.getByTestId('step-left-CSD')).toHaveCount(0);
  await cd.getByTestId('cd-redo').click();
  await expect(cd.getByTestId('step-left-CSD')).toContainText('50 cases over the total');
  // The 8oz view: every number times its pack's rate, reading only; back in cases, nothing changed.
  await cd.getByTestId('cd-unit-8oz').check();
  await expect(cd.getByTestId('cd-8oz-banner')).toBeVisible();
  await expect(table.locator('input')).toHaveCount(0);
  await expect(table.locator('tr', { hasText: 'Total CSD' }).first()).not.toContainText('1,050');
  await cd.getByTestId('cd-unit-cases').check();
  await expect(cd.getByTestId('cd-8oz-banner')).toHaveCount(0);
  await expect(csd).toHaveValue(/1,?000/);
  await expect(cd.getByTestId('step-left-CSD')).toContainText('50 cases over the total');
  // Another month picked: Total CSD stays 1,000 and its packs follow the new months' sales (July sold CANS150 only).
  const before = await sub.inputValue();
  await cd.getByTestId('month-drop').first().locator('summary').first().click();
  await cd.getByTestId('month-picker').locator('.cy-mp-row', { hasText: '2032' }).locator('label', { hasText: /Jul/ }).locator('input').check();
  await expect(cd.getByTestId('step-left-CSD')).toHaveCount(0);
  await expect(csd).toHaveValue(/1,?000/);
  await expect(sub).not.toHaveValue(before);
  // Sales history by month: its own table and months; picking a month there leaves the target as it is.
  await cd.getByTestId('step-month-cols').check();
  await expect(cd.getByTestId('step-hist-table')).toContainText('Sales 2032-10');
  await cd.waitForTimeout(300);
  const vals = () => table.locator('input').evaluateAll((els) => els.map((e) => (e as HTMLInputElement).value).join('|'));
  const snap = await vals();
  await cd.getByTestId('step-hist-months').locator('.cy-mp-row', { hasText: '2032' }).locator('label', { hasText: /Jul/ }).locator('input').check();
  await expect(cd.getByTestId('step-hist-table')).toContainText('Sales 2032-07');
  await cd.waitForTimeout(300);
  expect(await vals()).toBe(snap);
  // Whose sales: one department's sales of those months, then back to the whole company; the target stays.
  const histDept = cd.getByTestId('step-hist-dept');
  const histText = (await cd.getByTestId('step-hist-table').textContent()) ?? '';
  await histDept.selectOption({ index: 1 });
  await expect(cd.getByTestId('step-hist-table')).not.toHaveText(histText);
  await histDept.selectOption('');
  await expect(cd.getByTestId('step-hist-table')).toHaveText(histText);
  expect(await vals()).toBe(snap);
  // PAGO: no sales of last month's target here, the picker offers the other sources.
  await expect(cd.getByTestId('pago-src-pick')).toBeVisible();
  await cd.getByTestId('step-cat-next').click();
  await expect(cd.getByTestId('gm-table')).toContainText('CSD_CANS150');
  await expect(cd.getByTestId('gm-share-CSD_CANS150')).toContainText('%');
  await expect(cd.getByTestId('gm-hist-table')).toContainText('Sales 2032-07');
  // Approved: step 3 starts from the approved total (1,050), and Reopen goes back to step 2.
  const pk = cd.getByTestId('gm-table').getByLabel('New Target CSD_CANS150', { exact: true });
  const pv = Number((await pk.inputValue()).replace(/[^0-9.-]/g, ''));
  await pk.fill(String(pv + 50));
  await pk.press('Tab');
  await expect(cd.getByTestId('gm-left')).toContainText('50 cases over the total');
  await cd.getByTestId('approve-nt').click();
  await expect(cd.getByTestId('dept-table').locator('tbody tr').filter({ hasText: 'Total CSD' }).first()).toContainText('1,050');
  await cd.getByTestId('cd-dist-cat').check();
  await expect(cd.getByTestId('cd-by-category').getByLabel('CSD Target', { exact: true })).toHaveCount(0);
  await expect(cd.getByTestId('cd-by-category').locator('tbody tr').first()).toContainText('1,050');
  await cd.getByTestId('cd-reopen-nt').click();
  await expect(cd.getByTestId('approve-nt')).toBeVisible();
  // Start over from step 1 (empty), and Undo brings it back.
  await cd.getByRole('tab', { name: /Target by category/ }).click();
  await cd.getByTestId('step-start-from').selectOption('empty');
  await cd.getByTestId('step-start-btn').click();
  await expect(csd).toHaveValue('0');
  // The Undo above the table does the same as the one at the top.
  await cd.getByTestId('tbl-undo').first().click();
  await expect(csd).not.toHaveValue('0');
  await cdCtx.close();
  await api('put', `/admin/users/${head.id}/cd`, { cd: [] });
});
