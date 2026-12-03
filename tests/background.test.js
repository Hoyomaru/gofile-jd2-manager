// background.js のテスト。chrome API は tests/fake-chrome.js の作り物で置き換えて動かす。
// 実行: node --test "tests/*.test.js"
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { createFakeChrome, sendMessage } = require('./fake-chrome.js');

const chrome = createFakeChrome();
globalThis.chrome = chrome;
globalThis.self = globalThis;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const gofileTab = (id, contentId, extra = {}) => ({
  id, windowId: 1, url: `https://gofile.io/d/${contentId}`, title: `${contentId} · Gofile`,
  active: false, pinned: false, status: 'complete', ...extra,
});

let loaded;
test.beforeEach(async () => {
  loaded ??= import(pathToFileURL(path.join(__dirname, '..', 'background.js')).href);
  await loaded;
  await sleep(300); // 前のテストの遅らせた処理（バッジ・自動の重複整理・後ろで開くタブ）を終わらせてから片付ける
  for (const area of ['sync', 'local', 'session']) chrome.storage[area].clear();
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
  for (const file of ['background.js', 'popup.js']) {
    const src = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
    assert.doesNotMatch(src, /\bin done\b/, file);
    assert.doesNotMatch(src, /\bdone\[[^\]]+\](?!\s*=[^=])/, file); // 書き込み（done[id] = …）だけは許す
  }
});
