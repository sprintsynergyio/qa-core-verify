import { test } from '@playwright/test';
import { outerAssert } from './outer.js';

test('three levels', async ({ page }) => {
  await outerAssert(page);
});
