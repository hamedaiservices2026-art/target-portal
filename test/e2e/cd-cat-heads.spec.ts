import { expect, test, type Page } from '@playwright/test';
async function signIn(page: Page, username: string, password: string, path = '/') {
  await page.goto(path);
  await page.getByLabel('Username').fill(username);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
}
// A Head's CSD total typed beyond the CSD Target: Save and split by pack makes the Target follow it.
test('the CD types a Head\'s CSD total, then Save and split by pack moves the New Target to it', async ({ page, browser }) => {
  test.setTimeout(120_000);
  const P = '2031-10';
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
  const rows = ['2031-07', '2031-08', '2031-09'].map((month) => ({ month, routeCode: '314023', values: { CSD_CANS150: 30, CSD_CANS330: 60, CSD_NRB: 10, AquafinA_330: 10 } }));
  await api('post', '/admin/data/ops/routes', { kind: 'sales', rows: [...rows, { month: '2031-06', routeCode: '314023', values: { CSD_CANS150: 400 } }] });
  await page.reload();
  await page.getByRole('button', { name: 'Work out the New Target' }).click();
  await page.getByRole('button', { name: 'Send to the Commercial Director' }).click();
  const cdCtx = await browser.newContext();
  const cd = await cdCtx.newPage();
  await cd.setViewportSize({ width: 1500, height: 1000 });
  await signIn(cd, 'head1', 'manager-pass-123', `/cd/ops/${P}`);
  // Step 1: the target by category, then on to the target by pack.
  await expect(cd.getByTestId('step-cat-table')).toContainText('Total CSD');
  await cd.getByTestId('step-cat-next').click();
  await cd.getByTestId('approve-nt').click();
  await expect(cd.getByTestId('dept-table')).toContainText('CSD_CANS150');
  await cd.getByTestId('cd-dist-cat').check();
  await cd.getByTestId('cd-nt-open').check();
  await cd.getByTestId('month-drop').nth(1).locator('summary').first().click();
  await expect(cd.getByTestId('pack-month-picker')).toBeVisible();
  await cd.keyboard.press('Escape');
  const csdTarget = cd.getByTestId('cd-by-category').getByLabel(/^CSD (?!Target)/).first();
  await csdTarget.fill('1000');
  await csdTarget.press('Tab');
  await expect(cd.getByTestId('pack-rem-CSD_CANS150')).toHaveText('-270');
  await cd.getByTestId('cd-save-split').click();
  await expect(cd.getByTestId('pack-rem-CSD_CANS150')).toHaveText('0');
  await expect(cd.getByTestId('dept-table').locator('tbody tr').filter({ hasText: 'Total CSD' })).toContainText('1,000');
  await expect(cd.getByRole('status').filter({ hasText: 'Saved' }).first()).toBeVisible();
  await cd.waitForLoadState('networkidle');
  // A pack of the Head changed in the table by pack: the Head's Total CSD row shows the cases left to reach its total.
  const pc = cd.getByTestId('dept-table').getByLabel(/^CSD_CANS150 (?!New Target)/).first();
  const pv = Number((await pc.inputValue()).replace(/[^0-9.-]/g, ''));
  await pc.fill(String(pv - 50));
  await pc.press('Tab');
  await expect(cd.getByTestId('dept-table').locator('[data-testid^="dept-cat-gap-CSD-"]').first()).toContainText('50 cases left to reach the total');
  await pc.fill(String(pv));
  await pc.press('Tab');
  await expect(cd.getByTestId('dept-table').locator('[data-testid^="dept-cat-gap-CSD-"]')).toHaveCount(0);
  // The CSD Target typed: every CSD pack by its share of the CSD sales, so the packs add up to it.
  const tgt = cd.getByTestId('cd-by-category').getByLabel('CSD Target', { exact: true });
  await tgt.fill('1500');
  await tgt.press('Tab');
  await expect(cd.getByTestId('dept-table').locator('tbody tr').filter({ hasText: 'Total CSD' })).toContainText('1,500');
  await expect(cd.getByTestId('pack-rem-CSD_CANS150')).toHaveText('0');
  // Another month picked: the CSD total stays, its packs move to the new months' sales (CANS150 sold more in June).
  const cans = cd.getByTestId('dept-table').locator('tbody tr').filter({ hasText: 'CSD_CANS150' }).getByLabel(/CSD_CANS150 New Target|Presell/).first();
  const before = await cans.inputValue();
  await cd.getByTestId('month-drop').first().locator('summary').first().click();
  await cd.getByTestId('month-picker').locator('.cy-mp-row', { hasText: '2031' }).locator('label', { hasText: /Jun/ }).locator('input').check();
  await expect(cans).not.toHaveValue(before);
  await expect(cd.getByTestId('dept-table').locator('tbody tr').filter({ hasText: 'Total CSD' })).toContainText('1,500');
  // A sub row of CSD changed by hand: Total CSD stays 1,500 and the cases over (or left to reach) it show.
  const sub = cd.getByTestId('cd-by-category').getByLabel(/^CSD\/.+ Target$/).first();
  const was = Number((await sub.inputValue()).replace(/[^0-9.-]/g, ''));
  await sub.fill(String(was + 100));
  await sub.press('Tab');
  await expect(tgt).toHaveValue(/1,?500/);
  await expect(cd.getByTestId('cat-left-CSD')).toContainText('100 cases over the total');
  await expect(cd.getByTestId('cat-of-CSD')).toContainText('%');
  await expect(cd.getByTestId('dept-left-CSD')).toContainText('100 cases over the total');
  // Reset all categories: Total CSD stays 1,500 and is split again by sales, so nothing is left over.
  await cd.getByTestId('reset-all-cat').click();
  await expect(tgt).toHaveValue(/1,?500/);
  await expect(cd.getByTestId('cat-left-CSD')).toHaveCount(0);
  await expect(sub).toHaveValue(String(was).replace(/\B(?=(\d{3})+(?!\d))/g, ','));
  await cdCtx.close();
  // head1 is a Head again (other files check that a Head cannot open the CD page).
  await api('put', `/admin/users/${head.id}/cd`, { cd: [] });
});
