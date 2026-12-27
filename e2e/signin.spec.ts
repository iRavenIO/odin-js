// Signs a user in through the hosted pages and out again, with the built library.
// Needs `npm run build`, a running stack, a user with a password, and a public client whose redirect
// address is <base>/e2e-app/callback and whose logout address is <base>/e2e-app/.
import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';

const env = (name: string) => process.env[name] ?? '';

test('a user signs in with PKCE, stays over a reload and signs out', async ({ page }) => {
  const app = `${env('ODIN_BASE_URL')}/e2e-app/`;
  // The page is served under the installation's own origin, from the files of this repository.
  await page.route(`${app}**`, async (route) => {
    const path = new URL(route.request().url()).pathname.split('/e2e-app/')[1] ?? '';
    const file = path.startsWith('dist/') ? `../${path}` : './app/index.html';
    await route.fulfill({
      body: await readFile(new URL(file, import.meta.url)),
      contentType: path.startsWith('dist/') ? 'text/javascript' : 'text/html',
    });
  });

  await page.goto(`${app}?client=${env('ODIN_E2E_CLIENT_ID')}`);
  await expect(page.locator('#who')).toHaveText('signed out');
  await page.getByRole('button', { name: 'Sign in' }).click();

  // Heimdall's sign-in page.
  await expect(page).toHaveURL(/\/signin/);
  await page.getByLabel(/email/i).fill(env('ODIN_E2E_EMAIL'));
  // The address comes first, the password on the page after it.
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await page.getByLabel('Password', { exact: true }).fill(env('ODIN_E2E_PASSWORD'));
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();

  await expect(page.locator('#who')).toHaveText(env('ODIN_E2E_NAME'));
  expect(new URL(page.url()).searchParams.has('code')).toBe(false);
  expect(await page.evaluate(() => localStorage.length)).toBe(0);
  await page.reload();
  await expect(page.locator('#who')).toHaveText(env('ODIN_E2E_NAME'));
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.locator('#who')).toHaveText('signed out');
});
