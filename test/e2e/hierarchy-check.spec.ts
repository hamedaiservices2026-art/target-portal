import { expect, test } from '@playwright/test';

// Seed (scripts/seed-dev.ts): department TT, node "Head" (account head1, "Head TT") with
// "Sup S-01" under it (account sup1, "Supervisor S-01"), no employee IDs.
test('Hierarchy check lists each person with their account and flags what does not match', async ({ page }) => {
  await page.goto('/admin/users');
  await page.getByLabel('Username').fill('admin');
  await page.getByLabel('Password').fill('admin-pass-123');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'Users' })).toBeVisible();
  await page.getByRole('link', { name: 'Hierarchy check' }).click();
  await expect(page).toHaveURL(/\/admin\/hierarchy-check$/);
  const table = page.getByTestId('hc-table');
  await expect(table).toBeVisible();
  await page.getByTestId('hc-dept').selectOption('TT');
  const sup = page.getByTestId('hc-row').filter({ hasText: 'Sup S-01' });
  await expect(sup).toContainText('Supervisor');
  await expect(sup).toContainText('sup1');
  await expect(sup.getByTestId('hc-result')).toContainText('Account name differs');
  await expect(sup.getByTestId('hc-result')).toContainText('No employee ID');
  // The full list (not only problems) and the Excel download.
  await page.getByTestId('hc-only').uncheck();
  await expect(page.getByTestId('hc-row').filter({ hasText: 'head1' })).toHaveCount(1);
  const dl = page.waitForEvent('download');
  await page.getByTestId('hc-download').click();
  expect((await dl).suggestedFilename()).toBe('hierarchy_check.xlsx');
});
