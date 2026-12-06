import { expect, test, type Page } from '@playwright/test';

// Seed (scripts/seed-dev.ts): month 1, Sup S-01 is node 2 (in progress), managed
// by sup1, with the 4 mockup routes. CSD_PET1000 starts 5015 / 8234 / 6278 / 7973
// (total 27,500, cap 1,375). The tests run in order on one database: the last one
// submits the node.
const MANAGER = { username: 'sup1', password: 'manager-pass-123' };
const SCREEN = '/m/1/n/2';
const PET = 'CSD_PET1000';

async function signIn(page: Page) {
  await page.getByLabel('Username').fill(MANAGER.username);
  await page.getByLabel('Password').fill(MANAGER.password);
  await page.getByRole('button', { name: 'Sign in' }).click();
}

async function open(page: Page) {
  await page.goto(SCREEN);
  await signIn(page);
  await expect(page).toHaveURL(/\/m\/1\/n\/2$/);
  await expect(page.getByTestId('distribution-table')).toBeVisible();
}

const cell = (page: Page, pack: string, route: string) =>
  page.getByRole('textbox', { name: `${pack} · Route ${route}` });
const status = (page: Page, pack: string) => page.getByTestId(`status-${pack}`);
const submitBtn = (page: Page) => page.getByRole('button', { name: 'Submit to next level' });
const saveBtn = (page: Page) => page.getByRole('button', { name: 'Save draft' });

test('a short pack blocks submit; moving the cases to another route makes it OK', async ({ page }) => {
  await open(page);
  await expect(status(page, PET)).toHaveText('OK');
  await expect(page.getByTestId('passing')).toContainText('of');

  await cell(page, PET, '314023').fill('4815');
  await expect(status(page, PET)).toHaveText('Short by 200');
  await expect(page.getByTestId('submit-why')).toContainText(`${PET}: Short by 200`);
  await expect(page.getByTestId(`hint-${PET}-0`)).toHaveText('-200 from 5,015');
  await expect(submitBtn(page)).toBeDisabled();

  await cell(page, PET, '314075').fill('8434');
  await expect(status(page, PET)).toHaveText('OK');
  // Columns are in route order: 314023, 314052, 314062, 314075.
  await expect(page.getByTestId(`hint-${PET}-3`)).toHaveText('+200 from 8,234');
  await expect(page.getByTestId(`moved-${PET}`)).toHaveText('200 / 1,375');
  await expect(submitBtn(page)).toBeEnabled();

  // Per-pack reset puts the starting numbers back.
  await page.getByRole('button', { name: `Reset ${PET}` }).click();
  await expect(cell(page, PET, '314023')).toHaveValue('5,015');
  await expect(page.getByTestId(`hint-${PET}-0`)).toHaveText('start 5,015');
});

test('only the Admin (here working as the supervisor) can import the table from Excel', async ({ page }) => {
  await open(page);
  await expect(page.getByTestId('admin-import')).toHaveCount(0);
  await page.getByTestId('logout').click();
  await page.goto('/admin/users');
  await page.getByLabel('Username').fill('admin');
  await page.getByLabel('Password').fill('admin-pass-123');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByTestId('act-as-pick').fill('Supervisor S-01 (sup1)');
  await expect(page.getByTestId('act-as-bar')).toBeVisible();
  await page.goto(SCREEN);
  const tools = page.getByTestId('admin-import');
  await expect(tools).toBeVisible();
  const dl = page.waitForEvent('download');
  await tools.getByTestId('ai-template').click();
  const file = await (await dl).path();
  await tools.getByTestId('ai-file').setInputFiles(file!);
  await expect(tools.getByTestId('ai-msg')).toContainText('for 4 people');
  await page.getByTestId('act-as-stop').click();
});

test('Arabic-Indic digits are accepted; text and empty cells are invalid and block saving', async ({ page }) => {
  await open(page);
  const gat = cell(page, 'GATORADE', '314023'); // starts 21; pack total 66
  await gat.fill('٣٥٠');
  await expect(status(page, 'GATORADE')).toHaveText('Over by 329');
  await gat.press('Tab');
  await expect(gat).toHaveValue('350');
  await expect(saveBtn(page)).toBeEnabled();

  await gat.fill('12x');
  await expect(page.getByTestId('hint-GATORADE-0')).toHaveText('invalid number');
  await expect(gat).toHaveAttribute('aria-invalid', 'true');
  await expect(status(page, 'GATORADE')).toHaveText('Invalid number');
  await expect(saveBtn(page)).toBeDisabled();
  await expect(submitBtn(page)).toBeDisabled();

  await gat.fill('');
  await expect(page.getByTestId('hint-GATORADE-0')).toHaveText('invalid number');
  await expect(saveBtn(page)).toBeDisabled();

  await gat.fill('21');
  await expect(status(page, 'GATORADE')).toHaveText('OK');
  await expect(submitBtn(page)).toBeEnabled();
});

test('search, group tabs, filters and collapse narrow the table', async ({ page }) => {
  await open(page);
  // A route code shows only that member's column.
  await page.getByRole('searchbox').fill('314052');
  await expect(cell(page, PET, '314052')).toBeVisible();
  await expect(cell(page, PET, '314023')).toHaveCount(0);
  // A pack name filters rows.
  await page.getByRole('searchbox').fill('aquafina_5');
  await expect(page.locator('tr[data-pack]')).toHaveCount(1);
  await page.getByRole('button', { name: 'Clear filters' }).click();
  await expect(page.getByRole('searchbox')).toHaveValue('');

  await page.getByRole('button', { name: 'Water', exact: true }).click();
  await expect(page.locator('tr[data-pack="AquafinA_500"]')).toBeVisible();
  await expect(page.locator(`tr[data-pack="${PET}"]`)).toHaveCount(0);
  await page.getByRole('button', { name: 'All packs' }).click();

  await page.getByRole('textbox', { name: 'Filter My target' }).fill('>20000');
  await expect(page.locator(`tr[data-pack="${PET}"]`)).toBeVisible();
  await expect(page.locator('tr[data-pack="GATORADE"]')).toHaveCount(0);
  await page.getByRole('button', { name: 'Clear filters' }).click();

  await page.getByRole('button', { name: 'Collapse all' }).click();
  await expect(page.locator('tr[data-pack]')).toHaveCount(0);
  await expect(page.getByTestId('group-CSD')).toContainText('OK');
  await page.getByRole('button', { name: 'Expand all' }).click();
  await expect(page.locator(`tr[data-pack="${PET}"]`)).toBeVisible();
});

test('edits survive an expired session: saving sends to login, and after login the values are back', async ({ page }) => {
  await open(page);
  await cell(page, PET, '314023').fill('4815');
  await cell(page, PET, '314075').fill('8434');

  await page.context().clearCookies();
  await saveBtn(page).click();
  await expect(page).toHaveURL(/\/login\?next=%2Fm%2F1%2Fn%2F2/);
  await signIn(page);
  await expect(page).toHaveURL(/\/m\/1\/n\/2$/);
  await expect(page.getByTestId('restored-notice')).toBeVisible();
  await expect(cell(page, PET, '314023')).toHaveValue('4,815');
  await expect(cell(page, PET, '314075')).toHaveValue('8,434');

  // Now the save goes through; the copy in this tab is dropped.
  await saveBtn(page).click();
  await expect(page.getByTestId('notice')).toHaveText('Draft saved.');
  await page.reload();
  await expect(cell(page, PET, '314023')).toHaveValue('4,815'); // from the server's draft
  await expect(page.getByTestId('restored-notice')).toHaveCount(0);
});

test('in Arabic the table is right-to-left', async ({ page }) => {
  await open(page);
  const toAr = page.waitForResponse((r) => r.url().endsWith('/api/me') && r.request().method() === 'PATCH');
  await page.getByTestId('lang-toggle').click();
  await toAr;
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  await expect(page.getByRole('heading', { name: 'التوزيع على الفريق' })).toBeVisible();
  const table = page.getByTestId('distribution-table');
  await expect(table).toHaveCSS('direction', 'rtl');
  // The Pack column is on the right, the Status column to its left.
  const pack = await page.getByRole('columnheader', { name: 'العبوة', exact: true }).boundingBox();
  const st = await page.getByRole('columnheader', { name: 'الحالة', exact: true }).boundingBox();
  expect(pack!.x).toBeGreaterThan(st!.x);
  // Pack codes stay codes, numbers stay Western, inputs stay left-to-right.
  await expect(page.locator(`tr[data-pack="${PET}"] td.pack`)).toHaveText(PET);
  const input = page.getByRole('textbox', { name: `${PET} · الخط 314023` });
  await expect(input).toHaveAttribute('dir', 'ltr');
  await expect(status(page, PET)).toHaveText('سليم');

  const back = page.waitForResponse((r) => r.url().endsWith('/api/me') && r.request().method() === 'PATCH');
  await page.getByTestId('lang-toggle').click();
  await back;
  await expect(page.locator('html')).toHaveAttribute('dir', 'ltr');
});

test('a change made elsewhere shows "Changed elsewhere — reload" instead of overwriting', async ({ page }) => {
  await open(page);
  await cell(page, PET, '314023').fill('4816');
  // Another tab saves the draft: the version moves on.
  const ws = await (await page.request.get('/api/months/1/nodes/2')).json();
  const values = Object.fromEntries(ws.children.map((c: { key: string; values: unknown }) => [c.key, c.values]));
  const put = await page.request.put('/api/months/1/nodes/2/draft', { data: { values, version: ws.version } });
  expect(put.ok()).toBe(true);

  await saveBtn(page).click();
  await expect(page.getByTestId('stale-banner')).toContainText('Changed elsewhere — reload');
  await page.getByTestId('stale-banner').getByRole('button', { name: 'Reload' }).click();
  await expect(page.getByTestId('stale-banner')).toHaveCount(0);
  await expect(cell(page, PET, '314023')).toHaveValue('4,815');
});

test('Distribute: by category first, or directly by pack (as on the CD), and each split says what it changed', async ({ page }) => {
  await open(page);
  // Directly by pack is the default.
  await expect(page.getByTestId('dist-pack')).toBeChecked();
  await expect(page.getByTestId('by-category')).toHaveCount(0);
  await expect(page.getByTestId('split-bar-cat')).toHaveCount(0);
  // Directly by pack is the default, so no separate "Save and split by pack".
  await expect(page.getByTestId('pack-save-split')).toHaveCount(0);
  await page.getByTestId('split-avg-direct').click();
  await expect(page.getByTestId('split-msg-direct')).toBeVisible();
  await page.getByTestId('dist-cat').check();
  await expect(page.getByTestId('by-category')).toBeVisible();
  await page.getByTestId('split-avg-cat').click();
  await expect(page.getByTestId('split-msg-cat')).toBeVisible();
  // Sum Sales: the PAGO choice goes away and the note shows the sum formula; back to Average keeps the last choice.
  await expect(page.getByTestId('split-method-cat')).toHaveValue('mix');
  await page.getByTestId('split-basis-cat').selectOption('sum');
  await expect(page.getByTestId('split-method-cat')).toHaveCount(0);
  await expect(page.getByTestId('split-bar-cat').getByTestId('split-note')).toContainText('total sales of the selected months');
  if (process.env.SHOT) await page.getByTestId('split-bar-cat').screenshot({ path: '/tmp/claude-0/-home-user/d185b21e-8a0f-547c-9777-be58d6386cb8/scratchpad/sumsales.png' });
  await page.getByTestId('split-avg-cat').click();
  await expect(page.getByTestId('split-msg-cat')).toBeVisible();
  await page.getByTestId('split-basis-cat').selectOption('avg');
  await expect(page.getByTestId('split-method-cat')).toHaveValue('mix');
  await page.reload();
});

test('Download Excel gives both tables: by category and by pack, with each person', async ({ page }) => {
  await open(page);
  const [dl] = await Promise.all([page.waitForEvent('download'), page.getByTestId('dist-download').click()]);
  expect(dl.suggestedFilename()).toMatch(/^target_.*\.xlsx$/);
  const { default: readXlsx } = await import('read-excel-file/node');
  const sheets = (await readXlsx(await dl.path())) as unknown as { sheet: string; data: unknown[][] }[];
  expect(sheets.map((x) => x.sheet)).toEqual(['Distribute by category', 'Distribute by pack']);
  const rows = sheets[1]!.data;
  expect(rows[0]).toContain('Pack');
  expect(rows.some((r) => r[2] === PET)).toBe(true);
});

test('every table has its own Download Excel: the table by pack as on screen', async ({ page }) => {
  await open(page);
  const table = page.getByTestId('distribution-table');
  const btn = page.locator('.table-tools:has(+ .tablewrap [data-testid="distribution-table"]) [data-testid="table-download"]');
  const [dl] = await Promise.all([page.waitForEvent('download'), btn.click()]);
  const { default: readXlsx } = await import('read-excel-file/node');
  const sheets = (await readXlsx(await dl.path())) as unknown as { sheet: string; data: unknown[][] }[];
  const rows = sheets[0]!.data;
  expect(String(rows[0]![0])).toBe('Pack');
  const pet = rows.find((r) => r[0] === PET)!;
  expect(pet).toBeTruthy();
  expect(pet).toContain(Number((await cell(page, PET, '314023').inputValue()).replace(/,/g, '')));
  await expect(table).toBeVisible();
});

test('a category total typed for each person is split by pack with no Remaining, and Save keeps it', async ({ page }) => {
  await open(page);
  await page.getByTestId('dist-cat').check();
  const byCat = page.getByTestId('by-category');
  const csd = byCat.getByRole('textbox', { name: /^CSD \d+$/ });
  await expect(csd).toHaveCount(4);
  const cells = page.getByTestId('distribution-table').getByRole('textbox', { name: / · Route / });
  const start = await cells.evaluateAll((els) => els.map((e) => (e as HTMLInputElement).value));
  // Every category split by average sales first (packs only), so the other categories don't move below.
  await page.getByTestId('split-avg-packs').click();
  const num = async (i: number) => Number((await csd.nth(i).inputValue()).replace(/,/g, ''));
  const a = await num(0), b = await num(1);
  // +100 for the first route, then -100 for the second: the row adds up again.
  await csd.nth(0).fill(String(a + 100));
  await csd.nth(0).press('Enter');
  await expect(byCat.getByTestId('cat-rem-CSD')).toHaveText('-100');
  await csd.nth(1).fill(String(b - 100));
  await csd.nth(1).press('Enter');
  await expect(byCat.getByTestId('cat-rem-CSD')).toHaveText('0');
  await expect(csd.nth(0)).toHaveValue((a + 100).toLocaleString('en-US'));
  await expect(csd.nth(1)).toHaveValue((b - 100).toLocaleString('en-US'));
  // The threshold on the category table: CSD's cases moved between people (against the starts), and its cap.
  await expect(byCat.getByTestId('cat-moved-CSD')).toHaveText(/^[\d,]+ \/ [\d,]+$/);
  await expect(byCat.getByTestId('cat-moved-CSD').locator('.bad')).toHaveCount(0);
  // Every pack keeps its target: no Remaining anywhere in the table by pack.
  const rems = page.getByTestId('distribution-table').locator('[data-testid^="rem-"]');
  expect(await rems.count()).toBeGreaterThan(0);
  for (const r of await rems.allInnerTexts()) expect(r.trim()).toBe('0');
  // The category totals typed are not counted as cases moved: every pack passes the threshold.
  await expect(page.getByTestId('distribution-table').locator('[data-testid^="status-"]').filter({ hasNotText: 'OK' })).toHaveCount(0);
  // The split is the one "Split by average sales" (packs only) makes: pressing it changes nothing.
  const before = await cells.evaluateAll((els) => els.map((e) => (e as HTMLInputElement).value));
  await page.getByTestId('split-avg-packs').click();
  await page.waitForTimeout(300);
  expect(await cells.evaluateAll((els) => els.map((e) => (e as HTMLInputElement).value))).toEqual(before);
  await expect(csd.nth(0)).toHaveValue((a + 100).toLocaleString('en-US'));
  // A change in the table by pack leaves the category total typed as it is and shows what is left to fix.
  const firstCell = cells.first();
  const was = Number((await firstCell.inputValue()).replace(/,/g, ''));
  await firstCell.fill(String(was + 50));
  await firstCell.press('Tab');
  await expect(csd.nth(0)).toHaveValue((a + 100).toLocaleString('en-US'));
  await expect(byCat.getByTestId('cat-gap-CSD-0')).toHaveText('-50 in packs');
  await expect(page.getByTestId('cat-gaps')).toContainText('CSD -50');
  // Split by average sales (packs only) splits the totals typed again: no variance left.
  await page.getByTestId('split-avg-packs').click();
  await expect(byCat.getByTestId('cat-gap-CSD-0')).toHaveCount(0);
  await expect(page.getByTestId('cat-gaps')).toHaveCount(0);
  expect(await cells.evaluateAll((els) => els.map((e) => (e as HTMLInputElement).value))).toEqual(before);
  // Save and split by pack saves the draft: after a reload the numbers are back.
  await byCat.getByTestId('cat-save-split').click();
  await expect(page.getByText('Draft saved.')).toBeVisible();
  await page.reload();
  await expect(page.getByTestId('distribution-table')).toBeVisible();
  await page.getByTestId('dist-cat').check();
  await expect(csd.nth(0)).toHaveValue((a + 100).toLocaleString('en-US'));
  await expect(csd.nth(1)).toHaveValue((b - 100).toLocaleString('en-US'));
  expect(await cells.evaluateAll((els) => els.map((e) => (e as HTMLInputElement).value))).toEqual(before);
  // After the split, a shift between people is measured from it: 50 PET cases from one route to another.
  const pet = (r: string) => cell(page, PET, r);
  const p1 = Number((await pet('314023').inputValue()).replace(/,/g, '')), p2 = Number((await pet('314052').inputValue()).replace(/,/g, ''));
  await pet('314023').fill(String(p1 + 50));
  await pet('314052').fill(String(p2 - 50));
  await pet('314052').press('Tab');
  await expect(page.getByTestId(`moved-${PET}`)).toContainText(/^50 \/ /);
  // Reset to last saved: both tables back to the saved split.
  await byCat.getByTestId('reset-saved').click();
  expect(await cells.evaluateAll((els) => els.map((e) => (e as HTMLInputElement).value))).toEqual(before);
  await expect(page.getByTestId(`moved-${PET}`)).toContainText(/^0 \/ /);
  // Reset to the starting target: the category totals typed are cleared, the packs are the starts.
  await byCat.getByTestId('reset-start').click();
  await expect(byCat.getByTestId('cat-moved-CSD')).toHaveText('—');
  await expect(byCat.getByTestId('cat-rem-CSD')).toHaveText('0');
  // Back to the seeded draft for the next test.
  const now = await cells.evaluateAll((els) => els.map((e) => (e as HTMLInputElement).value));
  for (let i = 0; i < start.length; i++) if (now[i] !== start[i]) await cells.nth(i).fill(start[i]!);
  await expect(page.getByTestId('cat-gaps')).toHaveCount(0);
  await saveBtn(page).click();
  await expect(page.getByText('Draft saved.')).toBeVisible();
});

test('submitting a passing distribution makes the node submitted and read-only', async ({ page }) => {
  await open(page);
  await cell(page, PET, '314023').fill('4815');
  await cell(page, PET, '314075').fill('8434');
  await expect(submitBtn(page)).toBeEnabled();
  await submitBtn(page).click();
  await page.getByRole('button', { name: 'Yes, submit' }).click();

  await expect(page.getByTestId('node-status')).toHaveText('Submitted');
  await expect(page.getByTestId('notice')).toContainText('Submitted');
  await expect(cell(page, PET, '314023')).toBeDisabled();
  await expect(cell(page, PET, '314023')).toHaveValue('4,815');
  await expect(saveBtn(page)).toHaveCount(0);
  await expect(submitBtn(page)).toHaveCount(0);

  await page.reload();
  await expect(page.getByTestId('node-status')).toHaveText('Submitted');
  await expect(page.getByTestId('read-only')).toBeVisible();
  await expect(cell(page, PET, '314075')).toHaveValue('8,434');
});
