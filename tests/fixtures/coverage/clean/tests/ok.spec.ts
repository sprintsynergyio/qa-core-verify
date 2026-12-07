import { expect, test } from '@playwright/test';

test('opens home', async ({ page }) => {
  await page.goto('/home');
  await expect(page).toHaveURL('https://shop.example/home?ref=1');
});
