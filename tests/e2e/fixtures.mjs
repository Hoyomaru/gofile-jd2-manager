// E2E テストの土台。Playwright 同梱の Chromium にこの拡張機能を入れて起動する。
// - 読み込むフォルダは環境変数 EXT_DIR（既定はビルドの出力 .output/chrome-mv3。先に npm run build する）
// - gofile.io への要求は作り物のページと画面部品の JS（fake-gofile.mjs）で返し、127.0.0.1（作り物の JD2、fake-jd2.mjs）は通し、
//   それ以外の外への要求はすべて止める（名前解決を止める決まりからも 127.0.0.1 は外す）。
//   名前解決も止めるので、作り物を通らなかった要求も外へは出ない
// - テストごとに新しいプロファイルで起動する（storage は毎回空）
import { test as base, chromium, expect } from '@playwright/test';
import path from 'node:path';
import { fakeGofileModule, fakeGofilePage } from './fake-gofile.mjs';

const EXT_DIR = path.resolve(process.env.EXT_DIR || '.output/chrome-mv3');

async function routeRequest(route) {
  const url = new URL(route.request().url());
  if (url.protocol === 'chrome-extension:' || url.protocol === 'data:') return route.continue();
  // 作り物の JD2（fake-jd2.mjs。このパソコンの中だけ）
  if (url.protocol === 'http:' && url.hostname === '127.0.0.1') return route.continue();
  if (url.protocol === 'https:' && /^(www\.)?gofile\.io$/i.test(url.hostname)) {
    const js = fakeGofileModule(url);
    if (js) return route.fulfill({ status: 200, contentType: 'text/javascript; charset=utf-8', body: js });
    return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: fakeGofilePage(url) });
  }
  return route.abort('blockedbyclient');
}

export const test = base.extend({
  // biome-ignore lint/correctness/noEmptyPattern: Playwright は fixture の第 1 引数を分割代入の形で書くことを求める（使うものがなくても {}）
  context: async ({}, use) => {
    const context = await chromium.launchPersistentContext('', {
      channel: 'chromium',
      headless: !process.env.HEADED,
      args: [
        `--disable-extensions-except=${EXT_DIR}`,
        `--load-extension=${EXT_DIR}`,
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
        '--disable-background-networking',
        '--disable-component-update',
        '--no-first-run',
      ],
    });
    await context.route('**/*', routeRequest);
    await use(context);
    await context.close();
  },
  sw: async ({ context }, use) => {
    const sw = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
    await use(sw);
  },
  extensionId: async ({ sw }, use) => {
    await use(new URL(sw.url()).host);
  },
});

export { expect };

// ---- service worker の中で chrome API を呼ぶ ----
export const allTabs = (sw) => sw.evaluate(() => chrome.tabs.query({}));
export const gofileTabUrls = async (sw) =>
  (await allTabs(sw))
    .map((t) => t.pendingUrl || t.url)
    .filter((u) => /gofile\.io\/d\//.test(u))
    .sort();
export const storageGet = (sw, area, key) => sw.evaluate(([a, k]) => chrome.storage[a].get(k ?? null), [area, key ?? null]);
export const storageSet = (sw, area, items) => sw.evaluate(([a, i]) => chrome.storage[a].set(i), [area, items]);
export const badgeText = (sw) => sw.evaluate(() => chrome.action.getBadgeText({}));

// ポップアップをタブで開く
export async function openPopup(context, extensionId) {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  return page;
}

// Gofile のページを開く。拡張機能がすぐ閉じることがあるので、移動の失敗は無視する
export async function openGofile(context, id) {
  const page = await context.newPage();
  await page.goto(`https://gofile.io/d/${id}`).catch(() => {});
  return page;
}
