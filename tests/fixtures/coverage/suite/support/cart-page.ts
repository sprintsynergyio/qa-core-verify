import type { Page } from '@playwright/test';

export class CartPage {
  constructor(private page: Page) {}

  async open(): Promise<void> {
    await this.page.goto('/cart');
  }
}

export class UnusedPage {
  constructor(page: Page) {}
}

export class Shop {
  constructor(page: Page) {}
}

export class Notes {
  constructor(label: string) {
    void label;
  }
}
