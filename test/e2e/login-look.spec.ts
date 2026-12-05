import { expect, test, type Page } from '@playwright/test';

const ADMIN = { username: 'admin', password: 'admin-pass-123' };
const MANAGER = { username: 'sup1', password: 'manager-pass-123' };

async function signIn(page: Page, user: { username: string; password: string }) {
  await page.getByLabel('Username').fill(user.username);
  await page.getByLabel('Password').fill(user.password);
  await page.getByRole('button', { name: 'Sign in' }).click();
}

test('the sign-in page shows the logo, the new name and background 1 by default', async ({ page }) => {
  await page.goto('/login');
  await expect(page.getByTestId('login-bg-1')).toBeVisible();
  await expect(page.locator('.login-badge img')).toHaveAttribute('src', '/login/logo.png');
  await expect(page.locator('.login-name')).toHaveText('Target Management');
  await expect(page).toHaveTitle('Target Management');
});

test('the admin picks a background and every user sees it on the sign-in page', async ({ page, browser }) => {
  await page.goto('/login');
  await signIn(page, ADMIN);
  await page.getByTestId('nav-settings').click();
  await page.getByTestId('settings-nav').getByRole('link', { name: 'Sign-in page', exact: true }).click();
  await expect(page).toHaveURL(/\/admin\/login-look$/);
  await expect(page.getByTestId('ll-save')).toBeDisabled(); // the one in use is selected
  await page.getByTestId('ll-option-4').click();
  await page.getByTestId('ll-save').click();
  await expect(page.getByRole('status')).toContainText('Every user now sees this background');

  // A different browser, nobody signed in: the new background.
  const other = await browser.newPage();
  await other.goto('/login');
  await expect(other.getByTestId('login-bg-4')).toBeVisible();
  await signIn(other, MANAGER);
  await expect(other.getByTestId('home')).toBeVisible();
  await other.close();

  // Put the default back for the other tests.
  await page.getByTestId('ll-option-1').click();
  await page.getByTestId('ll-save').click();
  await expect(page.getByTestId('ll-option-1')).toHaveAttribute('aria-checked', 'true');
});
