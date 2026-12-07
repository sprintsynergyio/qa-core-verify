import type { Page } from '@playwright/test';

export async function skippedPath(page: Page): Promise<void> {
  await page.goto('/helper-only-from-skip');
}
