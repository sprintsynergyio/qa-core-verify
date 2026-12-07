import type { Page } from '@playwright/test';
import { midAssert } from './mid.js';

export async function outerAssert(page: Page): Promise<void> {
  await midAssert(page);
}
