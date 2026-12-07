import type { Page } from '@playwright/test';
import { openAdmin } from './admin.js';

export const PATH = '/from-const';

export async function openHome(page: Page): Promise<void> {
  await page.goto('/');
}

export async function unused(page: Page): Promise<void> {
  await openAdmin(page);
}
