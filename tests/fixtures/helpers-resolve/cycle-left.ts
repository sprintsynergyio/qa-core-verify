import type { Page } from '@playwright/test';
import { fromRight } from './cycle-right.js';

export async function fromLeft(page: Page): Promise<void> {
  await fromRight(page);
}
