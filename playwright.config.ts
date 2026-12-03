// E2E テストの設定。拡張機能を入れた Chromium の起動は tests/e2e/fixtures.mjs で行う
import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: 'tests/e2e',
  timeout: 30_000,
  expect: { timeout: 5_000 },
  // 拡張機能の service worker は 1 つのブラウザに 1 つなので、テストごとにブラウザを分けて順に流す
  workers: 1,
  fullyParallel: false,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['list'], ['github']] : 'list',
});
