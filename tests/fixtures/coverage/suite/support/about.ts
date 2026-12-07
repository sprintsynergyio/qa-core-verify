import type { Page } from '@playwright/test';

export async function openBarrel(page: Page): Promise<void> {
  await page.goto('/about');
}
