import type { Page } from '@playwright/test';

export async function openAdmin(page: Page): Promise<void> {
  await page.goto('/admin');
}
