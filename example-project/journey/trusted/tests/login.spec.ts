import { expect, test } from '@playwright/test';

test('login lands on the inventory page', async ({ page }) => {
  await page.goto('/');
  await expect(page).toHaveURL(/inventory/);
});
