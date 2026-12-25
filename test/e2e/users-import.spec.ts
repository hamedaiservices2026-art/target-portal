import { expect, test, type Page } from '@playwright/test';
import writeXlsxFile from 'write-excel-file/node';

// Admin › Users › Import users: emails (and IDs) from Excel, by username, with Update / Replace / Start over.
const SFX = Date.now().toString(36);
const A = `ima${SFX}`;
const B = `imb${SFX}`;
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
async function file(rows: string[][]) {
  const data = [['Username', 'Email'].map((value) => ({ value })), ...rows.map((r) => r.map((value) => ({ value })))];
  return { name: 'users.xlsx', mimeType: XLSX, buffer: await writeXlsxFile(data as never).toBuffer() };
}
async function emails(page: Page) {
  const r = await (await page.request.get('/api/admin/accounts')).json() as { accounts: { username: string; email: string | null }[] };
  return Object.fromEntries(r.accounts.filter((a) => a.username === A || a.username === B).map((a) => [a.username, a.email]));
}
async function load(page: Page, mode: 'add' | 'replace' | 'reset', rows: string[][]) {
  await page.getByTestId('users-import').click();
  await page.getByTestId(`imp-${mode}`).check();
  const done = page.waitForResponse((r) => r.url().endsWith('/api/admin/user-emails'));
  await page.getByTestId('users-import-file').setInputFiles(await file(rows));
  expect((await done).ok()).toBe(true);
}

test('users import: update keeps what is there, replace overwrites, start over clears first', async ({ page }) => {
  await page.goto('/admin/users');
  await page.getByLabel('Username').fill('admin');
  await page.getByLabel('Password').fill('admin-pass-123');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'Users' })).toBeVisible();
  for (const u of [A, B]) expect((await page.request.post('/api/admin/users', { data: { username: u, name: `Imp ${u}`, role: 'manager', password: 'first-pass-123' } })).status()).toBe(201);
  await page.reload();

  await load(page, 'add', [[A, `${A}@one.test`]]);
  await expect(page.getByTestId('users-flash')).toContainText('1 users updated.');
  // Update: A keeps its email, B (empty) gets one.
  await load(page, 'add', [[A, `${A}@two.test`], [B, `${B}@one.test`]]);
  await expect(page.getByTestId('users-flash')).toContainText('1 users updated. 1 values kept');
  expect(await emails(page)).toEqual({ [A]: `${A}@one.test`, [B]: `${B}@one.test` });
  // Replace: the file wins.
  await load(page, 'replace', [[A, `${A}@two.test`]]);
  expect(await emails(page)).toEqual({ [A]: `${A}@two.test`, [B]: `${B}@one.test` });
  // Start over: every email cleared, then the file.
  await load(page, 'reset', [[B, `${B}@two.test`]]);
  expect(await emails(page)).toEqual({ [A]: null, [B]: `${B}@two.test` });
});
