// 拡張機能を本物の Chromium に入れて、作り物の Gofile ページで動きを確かめる。
// 実行: npm run e2e（読み込むフォルダは EXT_DIR で変えられる）
import {
  test, expect, allTabs, gofileTabUrls, storageGet, storageSet, badgeText, openPopup, openGofile,
} from './fixtures.mjs';

const logOf = async (sw) => (await storageGet(sw, 'local', 'log')).log ?? [];
// タブを閉じてから履歴に書くまでに少し間があるので、最初の 1 件が出るまで待つ
const firstLog = async (sw) => {
  await expect.poll(async () => (await logOf(sw)).length).toBeGreaterThan(0);
  return (await logOf(sw))[0];
};

test('不存在のタブを閉じ、履歴に「不存在」で残す', async ({ context, sw }) => {
  const page = await openGofile(context, 'Gone1111');
  await page.waitForEvent('close');
  expect(await firstLog(sw)).toMatchObject({ contentId: 'Gone1111', reason: 'notFound', url: 'https://gofile.io/d/Gone1111' });
});

test('重複タブは後から開いた方を閉じ、最初のタブを残す', async ({ context, sw }) => {
  const first = await openGofile(context, 'Dup11111');
  await expect(first).toHaveTitle('Dup11111 folder · Gofile');
  const second = await context.newPage();
  const closed = second.waitForEvent('close');
  await second.goto('https://gofile.io/d/Dup11111?x=1').catch(() => {});
  await closed;
  expect(first.isClosed()).toBe(false);
  expect(await gofileTabUrls(sw)).toEqual(['https://gofile.io/d/Dup11111']);
  expect(await firstLog(sw)).toMatchObject({ contentId: 'Dup11111', reason: 'duplicate' });
});

test('Too many requests のタブは閉じずに、再試行の時刻をタイトルに出す', async ({ context, sw }) => {
  const page = await openGofile(context, 'Busy1111');
  await expect(page).toHaveTitle(/^⏳ \d\d:\d\d:\d\d に再試行 \(1\/5\) · Busy1111$/);
  const { retry } = await storageGet(sw, 'session', 'retry');
  expect(Object.values(retry)).toEqual([expect.objectContaining({ attempt: 1 })]);
  expect(page.isClosed()).toBe(false);
});

test('パスワード待ち: 数えてバッジとポップアップのボタンに出し、入力したら外す', async ({ context, sw, extensionId }) => {
  const page = await openGofile(context, 'Pw111111');
  await expect.poll(async () => Object.values((await storageGet(sw, 'session', 'password')).password ?? {})).toEqual(['Pw111111']);
  await expect.poll(() => badgeText(sw)).toBe('1');
  expect(await sw.evaluate(() => chrome.action.getTitle({})))
    .toBe('Gofile Tab Cleaner\n手を付けたほうがいいタブ：パスワード待ち 1');

  const popup = await openPopup(context, extensionId);
  await expect(popup.locator('#gotoPassword')).toBeVisible();
  await expect(popup.locator('#gotoPassword')).toHaveText('パスワード待ちのタブへ移る');

  await page.click('#unlock');
  await expect.poll(async () => Object.values((await storageGet(sw, 'session', 'password')).password ?? {})).toEqual([]);
  await expect.poll(() => badgeText(sw)).toBe('');
  await expect(popup.locator('#gotoPassword')).toBeHidden();
});

test('gofile-jd2 から「送った」と知らされたコンテンツは済みにし、また開いたら閉じる', async ({ context, sw }) => {
  const page = await openGofile(context, 'Sent1111');
  await expect(page).toHaveTitle('Sent1111 folder · Gofile');
  await page.evaluate(() => window.postMessage(
    { source: 'gofile-jd2', type: 'sent', urls: [location.href, 'https://gofile.io/d/Part1111#file=abc'] },
    location.origin,
  ));
  await expect.poll(async () => Object.keys((await storageGet(sw, 'local', 'done')).done ?? {})).toEqual(['Sent1111']);
  // 送ったタブ自身は閉じない
  await page.waitForTimeout(500);
  expect(page.isClosed()).toBe(false);

  await page.close();
  const again = await context.newPage();
  const closed = again.waitForEvent('close');
  await again.goto('https://gofile.io/d/Sent1111').catch(() => {});
  await closed;
  expect(await firstLog(sw)).toMatchObject({ contentId: 'Sent1111', reason: 'done' });
});

test('ポップアップ: 貼った URL を数え、開いているものを飛ばして残りを開く', async ({ context, sw, extensionId }) => {
  const open = await openGofile(context, 'Open1111');
  await expect(open).toHaveTitle('Open1111 folder · Gofile');
  const popup = await openPopup(context, extensionId);
  await popup.click('#openBox > summary');
  await popup.fill('#openText', [
    'https://gofile.io/d/Open1111',
    'New11111',
    'これ gofile.io/d/New22222 です',
    'hello',
  ].join('\n'));
  await expect(popup.locator('#openCount')).toHaveText('3 件・読み取れない行 1');
  await popup.click('#openGo');
  await expect(popup.locator('#openResult')).toHaveText('2 件を順に開きます。飛ばした分：開いている 1。読み取れなかった行 1 件');
  await expect.poll(() => gofileTabUrls(sw), { timeout: 10_000 }).toEqual([
    'https://gofile.io/d/New11111', 'https://gofile.io/d/New22222', 'https://gofile.io/d/Open1111',
  ]);
});

test('ポップアップ: 履歴は 2 回押すと消える', async ({ context, sw, extensionId }) => {
  const at = Date.now();
  await storageSet(sw, 'local', { log: [
    { url: 'https://gofile.io/d/Old11111', contentId: 'Old11111', title: 'Old one · Gofile', reason: 'duplicate', at },
    { url: 'https://gofile.io/d/Old22222', contentId: 'Old22222', title: '', reason: 'notFound', at },
  ] });
  const popup = await openPopup(context, extensionId);
  await expect(popup.locator('#log li.item')).toHaveCount(2);
  await expect(popup.locator('#log li.item').first()).toContainText('Old one');
  await popup.click('#clear');
  await expect(popup.locator('#clear')).toHaveText('もう一度押すと消します');
  expect(await logOf(sw)).toHaveLength(2);
  await popup.click('#clear');
  await expect(popup.locator('#log li.empty')).toHaveText('まだ閉じたタブはありません');
  expect(await logOf(sw)).toEqual([]);
});

test('ポップアップ: ↻ で開き直すと、タブを開いて履歴から外す', async ({ context, sw, extensionId }) => {
  await storageSet(sw, 'local', { log: [
    { url: 'https://gofile.io/d/Back1111', contentId: 'Back1111', title: 'Back folder · Gofile', reason: 'notFound', at: Date.now() },
  ] });
  const popup = await openPopup(context, extensionId);
  await popup.click('#log .reopen');
  await expect.poll(() => gofileTabUrls(sw)).toEqual(['https://gofile.io/d/Back1111']);
  await expect.poll(() => logOf(sw)).toEqual([]);
});

test('手動整理: 自動処理をオフにしていても、不存在のタブをページの中身で確かめて閉じる', async ({ context, sw, extensionId }) => {
  await storageSet(sw, 'sync', { autoNotFound: false });
  const gone = await openGofile(context, 'Gone2222');
  await expect(gone).toHaveTitle('Content not found · Gofile');
  await gone.waitForTimeout(800);
  expect(gone.isClosed()).toBe(false);

  const popup = await openPopup(context, extensionId);
  const closed = gone.waitForEvent('close');
  await popup.click('#scan');
  await closed;
  await expect(popup.locator('#result')).toContainText('重複 0 件・不存在 1 件');
  expect(await firstLog(sw)).toMatchObject({ contentId: 'Gone2222', reason: 'notFound' });
});

test('右クリック: ページの Gofile リンクをまとめて開く（ほかのサイトのリンクは開かない）', async ({ context, sw }) => {
  const page = await openGofile(context, 'Links111');
  await expect(page).toHaveTitle('Links111 · Gofile');
  const tab = (await allTabs(sw)).find((t) => t.url === 'https://gofile.io/d/Links111');
  const r = await sw.evaluate((tabId) => self.handleMenuClick({ menuItemId: 'openGofileLinks', frameId: 0 }, { id: tabId }), tab.id);
  expect(r).toMatchObject({ opened: 2, skipped: { open: 0, notFound: 0, done: 0 } });
  // 結果は右クリックしたページの右下に出す
  await expect(page.locator('#gofile-tab-cleaner-toast [role=status]')).toHaveText('Gofile Tab Cleaner：2 件を順に開きます');
  await expect.poll(() => gofileTabUrls(sw), { timeout: 10_000 }).toEqual([
    'https://gofile.io/d/Link1111', 'https://gofile.io/d/Link2222#file=abc-123', 'https://gofile.io/d/Links111',
  ]);
});

test('ポップアップ: 済みの記録を書き出し、読み込みの画面で別のプロファイルに足せる', async ({ context, sw, extensionId }) => {
  await storageSet(sw, 'local', { done: { Aaa11111: 1_700_000_000_000, Bbb22222: 1_700_000_000_500 } });
  const popup = await openPopup(context, extensionId);
  await popup.click('#auto > summary');
  await expect(popup.locator('#doneDesc')).toHaveText(/^2 件。/);
  const [download] = await Promise.all([popup.waitForEvent('download'), popup.click('#exportDone')]);
  expect(download.suggestedFilename()).toMatch(/^gofile-tab-cleaner-done-\d{8}\.json$/);
  const fs = await import('node:fs/promises');
  const file = JSON.parse(await fs.readFile(await download.path(), 'utf8'));
  expect(file).toMatchObject({ format: 'gofile-tab-cleaner/done', version: 1, count: 2 });

  // 別の環境のつもりで記録を入れ替え、書き出したファイルを読み込む
  await storageSet(sw, 'local', { done: { Bbb22222: 1_800_000_000_000, Ccc33333: 1 } });
  const [importPage] = await Promise.all([context.waitForEvent('page'), popup.click('#importDone')]);
  await importPage.waitForLoadState();
  expect(importPage.url()).toBe(`chrome-extension://${extensionId}/import.html`);
  await importPage.setInputFiles('#file', { name: 'done.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(file)) });
  await expect(importPage.locator('#preview')).toHaveText('2 件の記録があります');
  await importPage.click('#go');
  await expect(importPage.locator('#result')).toHaveText('1 件を足し、0 件の時刻を新しくしました。記録は全部で 3 件です。');
  expect((await storageGet(sw, 'local', 'done')).done).toEqual({
    Aaa11111: 1_700_000_000_000, Bbb22222: 1_800_000_000_000, Ccc33333: 1,
  });

  // 違う形のファイルは読み込まない
  await importPage.setInputFiles('#file', { name: 'x.json', mimeType: 'application/json', buffer: Buffer.from('{"format":"other"}') });
  await expect(importPage.locator('#preview')).toHaveText(/済みの記録のファイルではありません/);
  await expect(importPage.locator('#go')).toBeDisabled();
});

test('ポップアップ: たたんだ欄の開き具合を覚えている', async ({ context, extensionId }) => {
  const popup = await openPopup(context, extensionId);
  await expect(popup.locator('#auto')).not.toHaveAttribute('open');
  await popup.click('#auto > summary');
  // 開いた時の toggle イベントで覚える（イベントは少しあとに届く）
  await popup.waitForFunction(() => localStorage.getItem('open:auto') === '1');
  await popup.reload();
  await expect(popup.locator('#auto')).toHaveAttribute('open');
  await expect(popup.locator('#openBox')).not.toHaveAttribute('open');
});

test('ポップアップ: 「○分前」を書き換えても、↻ にあてたフォーカスが外れない', async ({ context, sw, extensionId }) => {
  await storageSet(sw, 'local', { log: [
    { url: 'https://gofile.io/d/Time1111', contentId: 'Time1111', title: 'Time folder · Gofile', reason: 'duplicate', at: Date.now() - 2 * 60_000 },
  ] });
  const popup = await context.newPage();
  await popup.clock.install();
  await popup.goto(`chrome-extension://${extensionId}/popup.html`);
  await expect(popup.locator('#log .meta')).toHaveText('Time1111 · 2分前');
  await popup.locator('#log .reopen').focus();
  await popup.clock.runFor(61_000);
  await expect(popup.locator('#log .meta')).toHaveText('Time1111 · 3分前');
  await expect(popup.locator('#log .reopen')).toBeFocused();
});
