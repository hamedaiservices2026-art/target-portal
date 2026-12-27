import { expect, test } from '@playwright/test';

test('Sign-ins & errors: a failed sign-in and a screen error are listed, the bell alerts, the error is marked as fixed', async ({ page }) => {
  await page.goto('/admin/monitoring');
  await page.getByLabel('Username').fill('admin');
  await page.getByLabel('Password').fill('wrong-guess');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('alert')).toBeVisible();
  await page.getByLabel('Password').fill('admin-pass-123');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'Sign-ins & errors' })).toBeVisible();

  const signins = page.getByTestId('mo-signin-row');
  await expect(signins.first()).toContainText('Signed in');
  await page.getByTestId('mo-failed').check();
  await expect(signins.first()).toContainText('Wrong password');

  const sent = page.waitForResponse((r) => r.url().endsWith('/api/my/screen-error'));
  await page.evaluate(() => { setTimeout(() => { throw new TypeError('e2e broken screen'); }, 0); });
  expect((await sent).status()).toBe(200);
  await page.reload();
  const row = page.getByTestId('mo-error-row').filter({ hasText: 'e2e broken screen' });
  await expect(row).toContainText('/admin/monitoring');
  await page.getByTestId('bell').click();
  await expect(page.getByRole('dialog')).toContainText('e2e broken screen');
  await page.getByTestId('bell').click();
  await row.getByRole('button', { name: 'Mark as fixed' }).click();
  await expect(row).toContainText('Fixed');

  await page.getByLabel('Also send alerts by email to').fill('it@example.com');
  await page.getByTestId('mo-save').click();
  await expect(page.getByTestId('mo-alerts')).toContainText('Saved.');
  await expect(page.getByTestId('mo-no-mail')).toBeVisible();
});
