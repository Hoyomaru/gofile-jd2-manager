// background（入り口 src/entrypoints/background.ts と、処理を分けた src/background/）のテスト。chrome API は tests/fake-chrome.ts の作り物で置き換えて動かす。
// 実行: npm test
import { test, beforeEach } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createFakeChrome, sendMessage, type FakeTab } from './fake-chrome';

const chrome = createFakeChrome();
// background は wxt/browser の browser を使う。読み込んだ時の globalThis.chrome を指すので、先に置く
(globalThis as { chrome?: unknown }).chrome = chrome;
const root = path.join(import.meta.dirname, '..');
const BACKGROUND_DIR = path.join(root, 'src/background');
// background のソース（入り口と src/background/ の全モジュール）
const BACKGROUND = [
  path.join(root, 'src/entrypoints/background.ts'),
  ...fs.readdirSync(BACKGROUND_DIR).filter((f) => f.endsWith('.ts')).map((f) => path.join(BACKGROUND_DIR, f)),
];
const POPUP = path.join(root, 'src/entrypoints/popup/main.ts');

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const gofileTab = (id: number, contentId: string, extra: Partial<FakeTab> = {}): FakeTab => ({
  id, windowId: 1, url: `https://gofile.io/d/${contentId}`, title: `${contentId} · Gofile`,
  active: false, pinned: false, status: 'complete', ...extra,
});

let loaded: Promise<void> | undefined;
beforeEach(async () => {
  // 最初の 1 回だけ読み込んで main() でリスナーを登録する（service worker が起きた時と同じ）
  loaded ??= import('../src/entrypoints/background').then((m) => { m.default.main(); });
  await loaded;
  await sleep(300); // 前のテストの遅らせた処理（バッジ・自動の重複整理・後ろで開くタブ）を終わらせてから片付ける
  for (const area of ['sync', 'local', 'session'] as const) chrome.storage[area].clear();
  chrome._state.tabs.length = 0;
  chrome._state.executeScript = async () => [{ result: false }];
});

// ---- ダウンロード済み（done）の引き方 ----
// done は { contentId: 時刻 } の普通のオブジェクトなので、`id in done` だと
// constructor・toString など Object のプロトタイプにある名前を「済み」と取り違える

test('openList: プロトタイプにある名前の ID を「済み」として飛ばさない', async () => {
  chrome.storage.local.data.done = { Real11: Date.now() };
  const r = await sendMessage(chrome, { type: 'openList', text: 'https://gofile.io/d/constructor\nhttps://gofile.io/d/Real11' });
  assert.deepEqual(r.skipped, { open: 0, notFound: 0, done: 1 });
  assert.equal(r.opened, 1);
});

test('自動の済み整理: 済みのタブは閉じ、プロトタイプにある名前の ID のタブは閉じない', async () => {
  chrome.storage.local.data.done = { Real11: Date.now() };
  chrome._state.tabs.push(gofileTab(1, 'Real11'), gofileTab(2, 'toString'), gofileTab(3, 'valueOf'));
  for (const t of chrome._state.tabs.slice()) chrome.tabs.onUpdated.emit(t.id, { url: t.url }, t);
  await sleep(600);
  assert.deepEqual(chrome._state.tabs.map((t) => t.id), [2, 3]);
});

test('done は isDone で引く（`id in done`・`done[id]` で読まない）', () => {
  for (const file of [...BACKGROUND, POPUP]) {
    const src = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(src, /\bin done\b/, file);
    assert.doesNotMatch(src, /\bdone\[[^\]]+\](?!\s*=[^=])/, file); // 書き込み（done[id] = …）だけは許す
  }
});

test('履歴（log）と済み（done）を書くのは log.ts・done.ts だけ（どちらも withLog の列に並べる）', () => {
  const owners = ['log.ts', 'done.ts'].map((f) => path.join(BACKGROUND_DIR, f));
  for (const file of BACKGROUND.filter((f) => !owners.includes(f))) {
    const src = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(src, /storage\.local\.(set|remove)\(\s*(\{\s*)?['"]?(log|done)\b/, file);
  }
  for (const file of owners) assert.match(fs.readFileSync(file, 'utf8'), /withLog\(/, file);
});

// ---- 履歴を消す ----
// 履歴（storage.local の log）の読み書きは background の 1 本の列（withLog）に並べる。
// ほかの書き込みの「読んでから書くまで」の間に消すと、消した履歴が書き戻されてしまうため

test('clearLog: 書き込み中の履歴があっても、消したものが戻らない', async () => {
  const old = { url: 'https://gofile.io/d/Old111', contentId: 'Old111', title: '', reason: 'duplicate', at: Date.now() - 1000 };
  chrome.storage.local.data.log = [old];
  chrome._state.tabs.push(gofileTab(5, 'Gone11', { title: 'Content not found · Gofile' }));

  // 不存在のタブを閉じて履歴に足す処理を、履歴を読んだところで止める
  let release!: () => void;
  const reached = new Promise<void>((resolve) => {
    chrome.storage.local.hooks.beforeGet = async (keys) => {
      if (keys !== 'log' && !(Array.isArray(keys) && keys.includes('log'))) return;
      chrome.storage.local.hooks.beforeGet = null;
      resolve();
      await new Promise<void>((r) => { release = r; });
    };
  });
  await sendMessage(chrome, { type: 'notFound', contentId: 'Gone11' }, { tab: { id: 5 } });
  await reached;

  const cleared = sendMessage(chrome, { type: 'clearLog' });
  await sleep(50);
  release();
  await cleared;
  await sleep(50);
  assert.deepEqual(chrome.storage.local.data.log, []);
});

test('ポップアップと設定の画面は storage.local に書かない（履歴や済みの書き込みは background に頼む）', () => {
  for (const file of [POPUP, path.join(root, 'src/entrypoints/options/main.ts')]) {
    const src = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(src, /storage\.local\.(set|remove|clear)\b/, file);
  }
});

// ---- パスワード待ち ----
// Chrome はページの中で URL だけが変わった時（pushState・ハッシュ・戻る）にも onUpdated で status: 'loading' を出す。
// その時に記録を消すと、content.js は同じ ID を知らせ直さないので、入力を待っているのに数から消える。
// 記録を消すのは、新しいページが始まった時（content.js の loaded・tooMany）・閉じた時・入力が済んだ時だけにする

test('パスワード待ち: ページの中で URL が変わった（status: loading）だけでは記録を消さない', async () => {
  chrome._state.tabs.push(gofileTab(7, 'Pw1111', { title: 'Files · Gofile' }));
  await sendMessage(chrome, { type: 'password', contentId: 'Pw1111' }, { tab: { id: 7 } });
  await sleep(50);
  chrome.tabs.onUpdated.emit(7, { status: 'loading', url: 'https://gofile.io/d/Pw1111#x' }, chrome._state.tabs[0]);
  await sleep(300);
  assert.deepEqual(chrome.storage.session.data.password, { 7: 'Pw1111' });
});

test('パスワード待ち: 新しいページが始まったら（loaded・tooMany）記録を消す', async () => {
  chrome._state.tabs.push(gofileTab(7, 'Pw1111'), gofileTab(8, 'Pw2222'));
  await sendMessage(chrome, { type: 'password', contentId: 'Pw1111' }, { tab: { id: 7 } });
  await sendMessage(chrome, { type: 'password', contentId: 'Pw2222' }, { tab: { id: 8 } });
  await sendMessage(chrome, { type: 'loaded' }, { tab: { id: 7 } });
  await sendMessage(chrome, { type: 'tooMany', contentId: 'Pw2222' }, { tab: { id: 8 } });
  await sleep(50);
  assert.deepEqual(chrome.storage.session.data.password, {});
});

test('パスワード待ち: 読み込み直してもまだ待っていれば、loaded のあとの知らせで記録が残る', async () => {
  chrome._state.tabs.push(gofileTab(7, 'Pw1111'));
  await sendMessage(chrome, { type: 'password', contentId: 'Pw1111' }, { tab: { id: 7 } });
  // content.js は読み込むたびに loaded を送り、まだ待っていれば続けて password を送る
  await sendMessage(chrome, { type: 'loaded' }, { tab: { id: 7 } });
  await sendMessage(chrome, { type: 'password', contentId: 'Pw1111' }, { tab: { id: 7 } });
  await sleep(50);
  assert.deepEqual(chrome.storage.session.data.password, { 7: 'Pw1111' });
});

// ---- バッジ ----
// タブが変わるたびに数え直すので、数えるのに要らない済みの記録（最大 2 万件）は読まない

test('バッジ: 数え直す時に済みの記録（done）を読まない', async () => {
  chrome.storage.local.data.done = { Real11: Date.now() };
  chrome._state.tabs.push(gofileTab(1, 'Aaa111'), gofileTab(2, 'Aaa111', { pinned: true }));
  const read: unknown[] = [];
  chrome.storage.local.hooks.beforeGet = async (keys) => { read.push(keys); };
  chrome.tabs.onUpdated.emit(1, { status: 'complete' }, chrome._state.tabs[0]);
  await sleep(400);
  assert.equal(chrome.action.badge.text, '1');
  assert.ok(!read.some((k) => k === 'done' || (Array.isArray(k) && k.includes('done'))), JSON.stringify(read));
});

test('バッジ: ツールチップに数の内訳を出し、0 なら名前だけにする', async () => {
  chrome._state.tabs.push(gofileTab(1, 'Aaa111'), gofileTab(2, 'Aaa111'), gofileTab(7, 'Pw1111'));
  await sendMessage(chrome, { type: 'password', contentId: 'Pw1111' }, { tab: { id: 7 } });
  await sleep(400);
  assert.equal(chrome.action.badge.text, '2');
  assert.equal(chrome.action.badge.title, 'Gofile Tab Cleaner\n手を付けたほうがいいタブ：重複 1・パスワード待ち 1');

  chrome._state.tabs.length = 0;
  chrome.tabs.onRemoved.emit(1, {});
  await sleep(400);
  assert.equal(chrome.action.badge.text, '');
  assert.equal(chrome.action.badge.title, 'Gofile Tab Cleaner');
});

// ---- 済みの記録の読み込み ----
const extensionPage = { url: 'chrome-extension://test-extension-id/options.html', tab: { id: 50 } };

test('importDone: 新しい時刻を残して合わせ、増えた数を返す', async () => {
  chrome.storage.local.data.done = { Aaa111: 5, Bbb222: 5 };
  const r = await sendMessage(chrome, { type: 'importDone', done: { Bbb222: 9, Ccc333: 1, Aaa111: 1 } }, extensionPage);
  assert.deepEqual(r, { added: 1, updated: 1, total: 3 });
  assert.deepEqual(chrome.storage.local.data.done, { Aaa111: 5, Bbb222: 9, Ccc333: 1 });
});

test('importDone: 拡張機能のページ以外（Gofile のページの content script など）からは受け付けない', async () => {
  chrome.storage.local.data.done = { Aaa111: 5 };
  const r = await sendMessage(chrome, { type: 'importDone', done: { Evil11: 1 } },
    { url: 'https://gofile.io/d/Aaa111', tab: { id: 3 } });
  assert.equal(r, undefined);
  assert.deepEqual(chrome.storage.local.data.done, { Aaa111: 5 });
});

test('importDone: 形の違う記録は合わせない', async () => {
  chrome.storage.local.data.done = { Aaa111: 5 };
  const r = await sendMessage(chrome, { type: 'importDone', done: { 'bad-id': 1, Ok1111: 'x' } }, extensionPage);
  assert.deepEqual(r, { added: 0, updated: 0, total: 1, invalid: 2 });
  assert.deepEqual(chrome.storage.local.data.done, { Aaa111: 5 });
});

// ---- 右クリックで開いた結果の知らせ ----
test('右クリック: 開いた結果を、右クリックしたページに知らせる', async () => {
  chrome._state.tabs.push(gofileTab(5, 'Page11'));
  const calls: { target: unknown; args?: unknown[] }[] = [];
  chrome._state.executeScript = async (opts) => { calls.push(opts as { target: unknown; args?: unknown[] }); return [{ result: null }]; };
  const r = await globalThis.handleMenuClick(
    { menuItemId: 'openGofileLinks', linkUrl: 'https://gofile.io/d/Page11', frameId: 0, editable: false, pageUrl: '' },
    { id: 5 } as Parameters<typeof globalThis.handleMenuClick>[1],
  );
  assert.deepEqual(r, { opened: 0, skipped: { open: 1, notFound: 0, done: 0 }, unreadable: 0 });
  await sleep(50);
  const toast = calls.find((c) => Array.isArray(c.args));
  assert.deepEqual(toast?.target, { tabId: 5 });
  assert.deepEqual(toast?.args, ['開くものはありませんでした。飛ばした分：開いている 1']);
});

test('右クリック: Gofile のリンクが見つからなければ、そう知らせる', async () => {
  chrome._state.tabs.push(gofileTab(5, 'Page11'));
  const calls: { args?: unknown[] }[] = [];
  chrome._state.executeScript = async (opts) => {
    const o = opts as { args?: unknown[] };
    calls.push(o);
    return [{ result: o.args ? null : 'https://example.com/\nただの文' }];
  };
  const r = await globalThis.handleMenuClick(
    { menuItemId: 'openGofileLinks', frameId: 0, editable: false, pageUrl: '' },
    { id: 5 } as Parameters<typeof globalThis.handleMenuClick>[1],
  );
  assert.deepEqual(r, { opened: 0, skipped: { open: 0, notFound: 0, done: 0 }, unreadable: 2 });
  await sleep(50);
  assert.deepEqual(calls.find((c) => c.args)?.args, ['Gofile のリンクは見つかりませんでした']);
});
