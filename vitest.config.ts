import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

// 単体テスト（tests/*.test.ts）。E2E（tests/e2e/）は Playwright で別に流す。
// WXT の Vitest プラグインは wxt/browser を WXT の作り物に差し替えるので使わない。
// background のテストは tests/fake-chrome.ts（競合を再現できる作り物）を globalThis.chrome に置いて動かす
export default defineConfig({
  resolve: {
    alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
  },
  test: {
    include: ['tests/*.test.ts'],
    environment: 'node',
  },
});
