import type { Page } from '@playwright/test';
import { backToA } from './cycle-a.js';

export async function fromB(page: Page): Promise<void> {
  await backToA(page);
}
