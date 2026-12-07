import { test } from '@playwright/test';
import { fromLeft } from './cycle-left.js';

test('import cycle', async ({ page }) => {
  await fromLeft(page);
});
