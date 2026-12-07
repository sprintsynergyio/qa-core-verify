import { expect, test } from '@playwright/test';
import { CartPage } from '../support/cart-page.js';
import { fromA } from '../support/cycle-a.js';
import { PATH, openHome } from '../support/routes.js';
import { skippedPath } from '../support/skipped-helper.js';

test('home', async ({ page }) => {
  await openHome(page);
  await expect(page).toHaveURL('https://shop.example/inventory');
  const cart = new CartPage(page);
  await cart.open();
  await test.step('sort products', async () => {
    await page.goto(PATH);
  });
  await expect(page).toHaveTitle('Shop');
});

test.skip('skipped route', async ({ page }) => {
  await page.goto('/only-skipped');
  await skippedPath(page);
  await expect(page).toHaveTitle('skipped');
});

test('dynamic', async ({ page }) => {
  const target = new URL('/nope', 'https://shop.example').pathname;
  await page.goto(target);
  await expect(page).toHaveTitle('dynamic');
});

test('cycle is not called', async ({ page }) => {
  await expect(page).toHaveTitle('cycle');
  void fromA;
});
