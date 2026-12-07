import type { Page } from '@playwright/test';
import { fromLeft } from './cycle-left.js';

export async function fromRight(page: Page): Promise<void> {
  await fromLeft(page);
}
