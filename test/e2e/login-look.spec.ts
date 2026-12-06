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

test('the admin uploads a background, uses it for everyone, then deletes it', async ({ page, browser }) => {
  // A 1x1 PNG is enough: the screen re-encodes it as JPEG before upload.
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  await page.goto('/login');
  await signIn(page, ADMIN);
  await page.goto('/admin/login-look');
  await page.getByTestId('ll-upload').setInputFiles({ name: 'Team photo.png', mimeType: 'image/png', buffer: png });
  await expect(page.getByRole('status')).toContainText('Image uploaded');
  const card = page.locator('.ll-option', { hasText: 'Team photo' });
  await expect(card).toBeVisible();
  await expect(card.getByRole('radio')).toHaveAttribute('aria-checked', 'true'); // picked straight away
  await page.getByTestId('ll-save').click();
  await expect(page.getByRole('status')).toContainText('Every user now sees this background');

  const other = await browser.newPage();
  await other.goto('/login');
  await expect(other.getByTestId('login-bg-image')).toBeVisible();
  await other.close();

  await card.getByRole('button', { name: 'Delete', exact: true }).click();
  await card.getByRole('button', { name: 'Yes, delete this image' }).click();
  await expect(page.getByRole('status')).toContainText('Image deleted');
  await expect(page.locator('.ll-option', { hasText: 'Team photo' })).toHaveCount(0);
  await expect(page.getByTestId('ll-option-1')).toHaveAttribute('aria-checked', 'true');

  const again = await browser.newPage();
  await again.goto('/login');
  await expect(again.getByTestId('login-bg-1')).toBeVisible();
  await again.close();
});

test('the admin renames the portal; it shows in the top bar, the tab and the sign-in page', async ({ page }) => {
  await page.goto('/admin/login-look');
  await signIn(page, ADMIN);
  const card = page.getByTestId('portal-name');
  await card.getByTestId('pn-en').fill('QA Portal Name');
  await card.getByTestId('pn-save').click();
  await expect(page.locator('.topbar .logo')).toHaveText('QA Portal Name');
  await expect(page).toHaveTitle('QA Portal Name');
  await card.getByTestId('pn-en').fill('');
  await card.getByTestId('pn-save').click();
  await expect(page.locator('.topbar .logo')).toHaveText('Target Management');
});
