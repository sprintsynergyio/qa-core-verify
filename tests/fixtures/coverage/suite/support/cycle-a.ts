import type { Page } from '@playwright/test';
import { fromB } from './cycle-b.js';

export async function fromA(page: Page): Promise<void> {
  await page.goto('/cycle');
  await fromB(page);
}

export async function backToA(page: Page): Promise<void> {
  await page.goto('/cycle-back');
}
