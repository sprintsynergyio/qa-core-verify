import { expect, test } from '@playwright/test';
import { openBarrel } from '../support/barrel.js';

test('barrel opens about', async ({ page }) => {
  await openBarrel(page);
  await expect(page).toHaveURL('/about');
});
