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

// ---- 履歴を消す ----
// 履歴（storage.local の log）の読み書きは background の 1 本の列（withLog）に並べる。
// ほかの書き込みの「読んでから書くまで」の間に消すと、消した履歴が書き戻されてしまうため

test('clearLog: 書き込み中の履歴があっても、消したものが戻らない', async () => {
  const old = { url: 'https://gofile.io/d/Old111', contentId: 'Old111', title: '', reason: 'duplicate', at: Date.now() - 1000 };
  chrome.storage.local.data.log = [old];
  chrome._state.tabs.push(gofileTab(5, 'Gone11', { title: 'Content not found · Gofile' }));

  // 不存在のタブを閉じて履歴に足す処理を、履歴を読んだところで止める
  let release;
  const reached = new Promise((resolve) => {
    chrome.storage.local.hooks.beforeGet = async (keys) => {
      if (keys !== 'log' && !(Array.isArray(keys) && keys.includes('log'))) return;
      chrome.storage.local.hooks.beforeGet = null;
      resolve();
      await new Promise((r) => { release = r; });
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

test('popup.js は storage.local に書かない（履歴や済みの書き込みは background に頼む）', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'popup.js'), 'utf8');
  assert.doesNotMatch(src, /storage\.local\.(set|remove|clear)\b/);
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
