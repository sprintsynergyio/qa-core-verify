import { test } from '@playwright/test';
import { deepAssert } from './reexport-barrel.js';

test('reexported assert', async ({ page }) => {
  await deepAssert(page);
});
