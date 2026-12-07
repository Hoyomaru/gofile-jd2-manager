// E2E テストの設定。拡張機能を入れた Chromium の起動は tests/e2e/fixtures.mjs で行う
import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: 'tests/e2e',
  timeout: 30_000,
  expect: { timeout: 5_000 },
  // 拡張機能の service worker は 1 つのブラウザに 1 つなので、テストごとにブラウザを分ける（tests/e2e/fixtures.mjs。
  // プロファイルも毎回新しい）。ブラウザどうしは何も共有しないので、手元では 4 つ同時に流す（約 33 秒 → 約 11 秒）。
  // CI は 1 つずつ（ランナーの CPU が少なく、待ち行列の間隔を測るテストが遅れやすいため）
  workers: process.env.CI ? 1 : 4,
  fullyParallel: true,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['list'], ['github']] : 'list',
});
