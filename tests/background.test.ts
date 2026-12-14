// background（入り口 src/entrypoints/background.ts と、処理を分けた src/background/）のテスト。chrome API は tests/fake-chrome.ts の作り物で置き換えて動かす。
// 実行: npm test
import { test, beforeEach, vi } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createFakeChrome, createFakeJd, sendMessage, type FakeTab } from './fake-chrome';

const chrome = createFakeChrome();
// background は wxt/browser の browser を使う。読み込んだ時の globalThis.chrome を指すので、先に置く
(globalThis as { chrome?: unknown }).chrome = chrome;
// JD2 のローカル API も作り物にする（本物の fetch で手元の JD2 を呼ばないように）。既定はつながらない
const jd = createFakeJd();
globalThis.fetch = jd.fetch as typeof fetch;
const root = path.join(import.meta.dirname, '..');
const BACKGROUND_DIR = path.join(root, 'src/background');
// background のソース（入り口と src/background/ の全モジュール）
const BACKGROUND = [
  path.join(root, 'src/entrypoints/background.ts'),
  ...fs
    .readdirSync(BACKGROUND_DIR)
    .filter((f) => f.endsWith('.ts'))
    .map((f) => path.join(BACKGROUND_DIR, f)),
];
const POPUP = path.join(root, 'src/entrypoints/popup/main.ts');

// 時計は作り物にする。テストの待ち（sleep・waitFor）は時計を進めるだけで、実際には待たない（待ち行列の 1.5 秒の間隔など）。
// setImmediate も作り物にする：fake-chrome の storage の読み書き（tick）も同じ時計で進み、待ちの間に順に終わる。
// shouldAdvanceTime: 作り物の時計も実際の時間で（1 ミリ秒ずつ）進む。テストが直接 await した処理の中に待ちがあっても止まらない
vi.useFakeTimers({
  shouldAdvanceTime: true,
  advanceTimeDelta: 1,
  toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate', 'Date'],
});
const sleep = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const gofileTab = (id: number, contentId: string, extra: Partial<FakeTab> = {}): FakeTab => ({
  id,
  windowId: 1,
  url: `https://gofile.io/d/${contentId}`,
  title: `${contentId} · Gofile`,
  active: false,
  pinned: false,
  status: 'complete',
  ...extra,
});

let loaded: Promise<void> | undefined;
beforeEach(async () => {
  // 最初の 1 回だけ読み込んで main() でリスナーを登録する（service worker が起きた時と同じ）
  loaded ??= import('../src/entrypoints/background').then((m) => {
    m.default.main();
  });
  await loaded;
  await sleep(300); // 前のテストの遅らせた処理（バッジ・自動の重複整理・後ろで開くタブ）を終わらせてから片付ける
  for (const area of ['sync', 'local', 'session'] as const) chrome.storage[area].clear();
  chrome._state.tabs.length = 0;
  chrome._state.executeScript = async () => [{ result: false }];
  chrome.alarms.names.clear();
  jd.reset();
});

// ---- ダウンロード済み（done）の引き方 ----
// done は { contentId: 時刻 } の普通のオブジェクトなので、`id in done` だと
// constructor・toString など Object のプロトタイプにある名前を「済み」と取り違える

test('openList: プロトタイプにある名前の ID を「済み」として飛ばさない', async () => {
  chrome.storage.local.data.done = { Real11: Date.now() };
  const r = await sendMessage(chrome, { type: 'openList', text: 'https://gofile.io/d/constructor\nhttps://gofile.io/d/Real11' });
  assert.deepEqual(r.skipped, { open: 0, queued: 0, notFound: 0, done: 1, full: 0 });
  assert.equal(r.queued, 1);
});

test('自動の済み整理: 済みのタブは閉じ、プロトタイプにある名前の ID のタブは閉じない', async () => {
  chrome.storage.local.data.done = { Real11: Date.now() };
  chrome._state.tabs.push(gofileTab(1, 'Real11'), gofileTab(2, 'toString'), gofileTab(3, 'valueOf'));
  for (const t of chrome._state.tabs.slice()) chrome.tabs.onUpdated.emit(t.id, { url: t.url }, t);
  await sleep(600);
  assert.deepEqual(
    chrome._state.tabs.map((t) => t.id),
    [2, 3],
  );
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
      await new Promise<void>((r) => {
        release = r;
      });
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
  chrome.storage.local.hooks.beforeGet = async (keys) => {
    read.push(keys);
  };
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
  assert.equal(chrome.action.badge.title, 'Gofile JD2 Manager\n手を付けたほうがいいタブ：重複 1・パスワード待ち 1');

  chrome._state.tabs.length = 0;
  chrome.tabs.onRemoved.emit(1, {});
  await sleep(400);
  assert.equal(chrome.action.badge.text, '');
  assert.equal(chrome.action.badge.title, 'Gofile JD2 Manager');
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
  const r = await sendMessage(
    chrome,
    { type: 'importDone', done: { Evil11: 1 } },
    { url: 'https://gofile.io/d/Aaa111', tab: { id: 3 } },
  );
  assert.equal(r, undefined);
  assert.deepEqual(chrome.storage.local.data.done, { Aaa111: 5 });
});

test('ポップアップ・設定の画面向けの頼みは、Gofile のページの content script からは受け付けない', async () => {
  const log = [{ url: 'https://gofile.io/d/Aaa111', reason: 'notFound', at: 1 }];
  chrome.storage.local.data.log = log;
  const fromPage = { url: 'https://gofile.io/d/Aaa111', tab: { id: 3 } };
  for (const type of ['clearLog', 'clearDone', 'queueClear', 'scanAll', 'status']) {
    assert.equal(await sendMessage(chrome, { type }, fromPage), undefined, type);
  }
  assert.equal(await sendMessage(chrome, { type: 'openList', text: 'gofile.io/d/Bbb222' }, fromPage), undefined);
  assert.deepEqual(chrome.storage.local.data.log, log);
  assert.equal(chrome.storage.local.data.openQueue, undefined);
  // ポップアップからなら受け付ける
  await sendMessage(chrome, { type: 'clearLog' });
  assert.deepEqual(chrome.storage.local.data.log ?? [], []);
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
  chrome._state.executeScript = async (opts) => {
    calls.push(opts as { target: unknown; args?: unknown[] });
    return [{ result: null }];
  };
  const r = await globalThis.handleMenuClick(
    { menuItemId: 'openGofileLinks', linkUrl: 'https://gofile.io/d/Page11', frameId: 0, editable: false, pageUrl: '' },
    { id: 5 } as Parameters<typeof globalThis.handleMenuClick>[1],
  );
  assert.deepEqual(r, { queued: 0, skipped: { open: 1, queued: 0, notFound: 0, done: 0, full: 0 }, unreadable: 0 });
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
  const r = await globalThis.handleMenuClick({ menuItemId: 'openGofileLinks', frameId: 0, editable: false, pageUrl: '' }, {
    id: 5,
  } as Parameters<typeof globalThis.handleMenuClick>[1]);
  assert.deepEqual(r, { queued: 0, skipped: { open: 0, queued: 0, notFound: 0, done: 0, full: 0 }, unreadable: 2 });
  await sleep(50);
  assert.deepEqual(calls.find((c) => c.args)?.args, ['Gofile のリンクは見つかりませんでした']);
});

// ---- 待ち行列（URL をまとめて開く・右クリック・履歴の「すべて開く」）----
// storage.local の openQueue に残し、REOPEN_GAP ずつ間隔をあけて開く。上限・一時停止・中止がある。
// storage.session の queueLive がない（ブラウザを起動し直した・拡張機能を入れ直した）待ち行列は、開かずに一時停止にする

const openedIds = () => chrome._state.tabs.map((t) => (t.pendingUrl || t.url).replace('https://gofile.io/d/', ''));
// cond を満たすまで、時計を 20 ミリ秒ずつ進める。
// cond には、確かめたい最後の状態を書く（途中の目印で止めない）。時計を進めている間に予約した setImmediate は
// 1 ミリ秒後に回されるので、storage の読み書きが続く処理は 1 回ごとに時計が 1 ミリ秒進む。
// 20 ミリ秒の区切りがちょうど処理の途中に来ると、その時点で止まる（例：タブは開いたが、待ち行列からはまだ外していない）。
// 区切りがどこに来るかは、時計が実際の時間でも進む分（shouldAdvanceTime）で変わるので、負荷が高い時だけまれに起きる
async function waitFor(cond: () => boolean, timeout = 4000): Promise<void> {
  for (const end = Date.now() + timeout; !cond(); await sleep(20)) {
    if (Date.now() > end) throw new Error('時間内に条件を満たしませんでした');
  }
}
const queueOf = () => chrome.storage.local.data.openQueue as { items: { url: string }[]; paused: boolean } | undefined;
const item = (id: string) => ({ url: `https://gofile.io/d/${id}` });

test('待ち行列: 開いている途中でも足せる。待ち行列にある contentId は飛ばす', async () => {
  const r1 = await sendMessage(chrome, { type: 'openList', text: 'gofile.io/d/Que111\ngofile.io/d/Que222' });
  const r2 = await sendMessage(chrome, { type: 'openList', text: 'gofile.io/d/Que222\ngofile.io/d/Que333' });
  assert.equal(r1.queued, 2);
  assert.deepEqual(r2, { queued: 1, skipped: { open: 0, queued: 1, notFound: 0, done: 0, full: 0 }, unreadable: 0 });
  await waitFor(() => openedIds().length === 3, 6000);
  assert.deepEqual(openedIds(), ['Que111', 'Que222', 'Que333']);
  await waitFor(() => !queueOf());
});

test('待ち行列: 開いている Gofile のタブが上限に達している間は開かず、閉じたら次を開く', async () => {
  chrome.storage.sync.data.openLimit = 1;
  chrome._state.tabs.push(gofileTab(1, 'Have11'));
  const r = await sendMessage(chrome, { type: 'openList', text: 'gofile.io/d/Next11' });
  assert.equal(r.queued, 1);
  await sleep(300);
  assert.deepEqual(openedIds(), ['Have11']);
  const st = await sendMessage(chrome, { type: 'status' });
  assert.deepEqual(st.queue, { remaining: 1, paused: false, waiting: true, limit: 1 });

  await chrome.tabs.remove(1);
  // タブを開いてから待ち行列から外すので、外し終わるまで待つ
  await waitFor(() => openedIds().includes('Next11') && !queueOf());
  assert.deepEqual(openedIds(), ['Next11']);
});

test('待ち行列: 一時停止の間は開かず、再開すると開く。中止すると空にする', async () => {
  chrome.storage.session.data.queueLive = true;
  chrome.storage.local.data.openQueue = { items: [item('Pau111'), item('Pau222')], paused: true };
  chrome.tabs.onRemoved.emit(999, {});
  await sleep(200);
  assert.deepEqual(openedIds(), []);
  assert.equal((await sendMessage(chrome, { type: 'status' })).queue.paused, true);

  await sendMessage(chrome, { type: 'queueResume' });
  await waitFor(() => openedIds().length === 1);
  await sendMessage(chrome, { type: 'queuePause' });
  await sleep(1800); // 間隔（1.5 秒）を過ぎても、止めた後は開かない
  assert.deepEqual(openedIds(), ['Pau111']);
  assert.equal(queueOf()?.paused, true);

  await sendMessage(chrome, { type: 'queueClear' });
  assert.equal(queueOf(), undefined);
  assert.deepEqual((await sendMessage(chrome, { type: 'status' })).queue, {
    remaining: 0,
    paused: false,
    waiting: false,
    limit: 0,
  });
});

test('待ち行列: service worker が止まって起き直しても、残りを続けて開く', async () => {
  chrome.storage.session.data.queueLive = true;
  chrome.storage.local.data.openQueue = { items: [item('Wake11')], paused: false };
  chrome.alarms.onAlarm.emit({ name: 'openQueue' });
  await waitFor(() => openedIds().includes('Wake11'));
});

test('待ち行列: ブラウザを起動し直した後に残っていた分は、開かずに一時停止にする', async () => {
  chrome.storage.local.data.openQueue = { items: [item('Boot11')], paused: false };
  chrome.tabs.onRemoved.emit(999, {});
  await waitFor(() => queueOf()?.paused === true);
  await sleep(100);
  assert.deepEqual(openedIds(), []);
  // 再開すれば開く
  await sendMessage(chrome, { type: 'queueResume' });
  await waitFor(() => openedIds().includes('Boot11'));
});

test('待ち行列: 待っている間に済み・不存在・開いている状態になったものは、開く時に飛ばす', async () => {
  chrome.storage.sync.data.openLimit = 1;
  chrome._state.tabs.push(gofileTab(1, 'Hold11'));
  await sendMessage(chrome, {
    type: 'openList',
    text: 'gofile.io/d/Late11\ngofile.io/d/Gone11\ngofile.io/d/Dupe11\ngofile.io/d/Keep11',
  });
  chrome.storage.local.data.done = { Late11: Date.now() };
  chrome.storage.local.data.log = [
    { url: 'https://gofile.io/d/Gone11', contentId: 'Gone11', title: '', reason: 'notFound', at: Date.now() },
  ];
  chrome._state.tabs.push(gofileTab(2, 'Dupe11'));
  chrome.storage.sync.data.openLimit = 3;
  chrome.storage.onChanged.emit({ openLimit: { newValue: 3 } }, 'sync');
  await waitFor(() => !queueOf());
  assert.deepEqual(openedIds(), ['Hold11', 'Dupe11', 'Keep11']);
});

test('待ち行列: 履歴の「すべて開く」は済み・不存在でも開き、済みで閉じない扱いにして履歴から外す', async () => {
  const at = Date.now();
  chrome.storage.local.data.done = { Hist11: at };
  const entries = [
    { url: 'https://gofile.io/d/Hist11', contentId: 'Hist11', title: '', reason: 'done', at },
    { url: 'https://gofile.io/d/Hist22', contentId: 'Hist22', title: '', reason: 'notFound', at: at - 1 },
  ];
  chrome.storage.local.data.log = entries;
  await sendMessage(chrome, { type: 'reopen', entries, focus: false });
  await waitFor(() => openedIds().length === 2);
  await waitFor(() => (chrome.storage.local.data.log as unknown[]).length === 0);
  const allowed = chrome.storage.session.data.allowDone as number[];
  assert.deepEqual(allowed.sort(), chrome._state.tabs.map((t) => t.id).sort());
});

test('待ち行列: ↻（1 件・そのタブへ移る）は、待ち行列が上限で止まっていてもすぐ開く', async () => {
  chrome.storage.sync.data.openLimit = 1;
  chrome._state.tabs.push(gofileTab(1, 'Busy11'));
  await sendMessage(chrome, { type: 'openList', text: 'gofile.io/d/Wait11' });
  const e = { url: 'https://gofile.io/d/Now111', contentId: 'Now111', title: '', reason: 'duplicate', at: Date.now() };
  chrome.storage.local.data.log = [e];
  await sendMessage(chrome, { type: 'reopen', entries: [e], focus: true });
  assert.deepEqual(openedIds(), ['Busy11', 'Now111']);
  assert.equal(queueOf()?.items.length, 1);
});

test('待ち行列: 2,000 件を超えた分は入れない', async () => {
  chrome.storage.sync.data.openLimit = 1;
  chrome._state.tabs.push(gofileTab(1, 'Full11'));
  const text = Array.from({ length: 2001 }, (_, i) => `gofile.io/d/Q${i}x`).join('\n');
  const r = await sendMessage(chrome, { type: 'openList', text });
  assert.equal(r.queued, 2000);
  assert.equal(r.skipped.full, 1);
  assert.equal(queueOf()?.items.length, 2000);
});

test('待ち行列: 前の仕組み（開いている途中は断る・空くまで待つ）が残っていない', () => {
  for (const file of [...BACKGROUND, POPUP]) {
    assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /reopenState|getReopenState|openListWhenFree|reopenProgress/, file);
  }
  for (const f of ['open.ts', 'menu.ts', 'queue.ts']) {
    assert.doesNotMatch(fs.readFileSync(path.join(BACKGROUND_DIR, f), 'utf8'), /busy/, f);
  }
});

test('待ち行列: 開いたばかりで URL がまだ見えないタブも上限に数える（上限を超えて開かない）', async () => {
  chrome.storage.sync.data.openLimit = 2;
  chrome._state.tabs.push(gofileTab(1, 'Base11'));
  await sendMessage(chrome, { type: 'openList', text: 'gofile.io/d/Mid111\ngofile.io/d/Over11' });
  await waitFor(() => chrome._state.tabs.length === 2);
  // 読み込みの途中は、URL が Gofile に見えないことがある
  const created = chrome._state.tabs[1]!;
  created.pendingUrl = undefined;
  created.url = '';
  await sleep(2000); // 間隔（1.5 秒）を過ぎても開かない
  assert.equal(chrome._state.tabs.length, 2);
  assert.equal(queueOf()?.items.length, 1);
  assert.equal((await sendMessage(chrome, { type: 'status' })).queue.waiting, true);
});

// ---- ダウンロード済み：JD2 で落とし終えるのを見届ける ----
// Gofile のページから JD2 へ送れたら、JD2 のローカル API につながれば JD2 待ち（storage.local の jdPending）にし、
// 1 分ごとのアラームで JD2 の一覧を見て、落とし終えたら済み（done）にする。つながらなければ、すぐ済みにする

const doneIds = () => Object.keys((chrome.storage.local.data.done as object | undefined) ?? {});
const pendingOf = () => chrome.storage.local.data.jdPending as Record<string, { seenAt?: number }> | undefined;
const jdLink = (uuid: number, id: string, finished: boolean) => ({
  uuid,
  url: `https://gofile.io/d/${id}`,
  finished,
  running: !finished,
  bytesLoaded: finished ? 100 : 10,
  bytesTotal: 100,
  speed: 0,
});
// Gofile のページ（タブ tabId）の「JD2 へ送る」で送る。Click'n'Load は受け付ける（ローカル API は jd.apiOnline しだい）
const sent = (urls: string[], tabId = 5) => {
  jd.online = true;
  return sendMessage(chrome, { type: 'cnlSend', urls }, { tab: { id: tabId, url: urls[0] }, url: urls[0] });
};

test('JD2 待ち: JD2 につながらなければ、送れた時にすぐ済みにする（#file= 付きは覚えない）', async () => {
  chrome._state.tabs.push(gofileTab(5, 'Off111'));
  jd.apiOnline = false;
  await sent(['https://gofile.io/d/Off111', 'https://gofile.io/d/Part11#file=abc']);
  await waitFor(() => doneIds().length === 1, 8000);
  assert.deepEqual(doneIds(), ['Off111']);
  assert.equal(pendingOf(), undefined);
  assert.ok(!chrome.alarms.names.has('jdWatch'));
  // 送ったタブは閉じない扱いにする
  assert.ok((chrome.storage.session.data.allowDone as number[]).includes(5));
});

test('JD2 待ち: 接続先が空（見届けない）なら JD2 を呼ばずにすぐ済みにする', async () => {
  chrome.storage.sync.data.jdApiUrl = '';
  jd.online = true;
  await sent(['https://gofile.io/d/NoJd11']);
  await waitFor(() => doneIds().includes('NoJd11'));
  // 呼んだのは送る（Click'n'Load）だけ
  assert.deepEqual(jd.calls, ['flashgot']);
  assert.equal(pendingOf(), undefined);
});

test('JD2 待ち: つながれば待ちにし、JD2 で落とし終えたら済みにして見張りを止める', async () => {
  jd.online = true;
  jd.downloads = [jdLink(1, 'Wait11', false), jdLink(2, 'Wait11', true), jdLink(3, 'Other1', false)];
  chrome._state.tabs.push(gofileTab(5, 'Wait11'));
  await sent(['https://gofile.io/d/Wait11']);
  // 送った直後にも 1 回見る（一覧で見えた時刻を覚える）
  await waitFor(() => !!pendingOf()?.Wait11?.seenAt);
  assert.deepEqual(doneIds(), []);
  assert.ok(chrome.alarms.names.has('jdWatch'));
  assert.equal((await sendMessage(chrome, { type: 'status' })).jdPending, 1);
  // JD2 へのリクエストの Origin を外す決まりを、呼ぶ前に入れている
  assert.deepEqual(
    chrome.declarativeNetRequest.sessionRules.map((r) => r.id),
    [1],
  );

  // まだ落としている途中：待ちのまま
  chrome.alarms.onAlarm.emit({ name: 'jdWatch' });
  await sleep(500);
  assert.deepEqual(doneIds(), []);
  assert.ok(pendingOf()?.Wait11);

  // 落とし終えた
  jd.downloads = [jdLink(1, 'Wait11', true), jdLink(2, 'Wait11', true), jdLink(3, 'Other1', false)];
  chrome.alarms.onAlarm.emit({ name: 'jdWatch' });
  await waitFor(() => doneIds().includes('Wait11') && !pendingOf() && !chrome.alarms.names.has('jdWatch'));
});

test('JD2 待ち: 見張りの途中で JD2 につながらなくなっても、待ちのまま変えない', async () => {
  const entry = { sentAt: Date.now(), links: {} };
  chrome.storage.local.data.jdPending = { Gap111: entry };
  chrome.alarms.names.add('jdWatch');
  chrome.alarms.onAlarm.emit({ name: 'jdWatch' });
  await sleep(8000); // 呼び直しを待ち終える
  assert.ok(jd.calls.includes('downloadsV2/queryLinks'));
  assert.deepEqual(pendingOf(), { Gap111: entry });
  assert.deepEqual(doneIds(), []);
  assert.ok(chrome.alarms.names.has('jdWatch'));
});

test('JD2 待ち: 一覧に出てこないまま 10 分たったら、済みにせず待ちから外す', async () => {
  jd.online = true;
  chrome.storage.local.data.jdPending = { Lost11: { sentAt: Date.now() - 11 * 60_000, links: {} } };
  chrome.alarms.names.add('jdWatch');
  chrome.alarms.onAlarm.emit({ name: 'jdWatch' });
  await waitFor(() => !pendingOf() && !chrome.alarms.names.has('jdWatch'));
  assert.deepEqual(doneIds(), []);
});

test('JD2 待ち: 見届けない設定に変えたら、待っていたものは次の見張りで済みにする', async () => {
  chrome.storage.sync.data.jdApiUrl = '';
  chrome.storage.local.data.jdPending = { Turn11: { sentAt: Date.now(), links: {} } };
  chrome.alarms.onAlarm.emit({ name: 'jdWatch' });
  await waitFor(() => doneIds().includes('Turn11') && !pendingOf());
});

test('JD2 待ち: 済みの記録を消すと、JD2 待ちも消す', async () => {
  chrome.storage.local.data.done = { Aaa111: 1 };
  chrome.storage.local.data.jdPending = { Bbb222: { sentAt: Date.now(), links: {} } };
  await sendMessage(chrome, { type: 'clearDone' });
  assert.equal(chrome.storage.local.data.done, undefined);
  assert.equal(pendingOf(), undefined);
});

test('JD2 待ち: ブラウザを起動した時、待ちが残っていれば見張りを続ける', async () => {
  chrome.storage.local.data.jdPending = { Boot22: { sentAt: Date.now(), links: {} } };
  chrome.runtime.onStartup.emit();
  await waitFor(() => chrome.alarms.names.has('jdWatch'));
});

test('checkJd: 設定の画面から JD2 につながるか確かめる（拡張機能のページからだけ受け付ける）', async () => {
  const fromOptions = { url: 'chrome-extension://test-extension-id/options.html' };
  jd.online = true;
  assert.deepEqual(await sendMessage(chrome, { type: 'checkJd', url: '127.0.0.1:3128' }, fromOptions), { version: jd.version });
  assert.match(
    (await sendMessage(chrome, { type: 'checkJd', url: 'http://192.168.0.2:3128' }, fromOptions)).error,
    /127\.0\.0\.1/,
  );
  assert.equal(
    await sendMessage(chrome, { type: 'checkJd', url: '127.0.0.1:3128' }, { url: 'https://gofile.io/d/Aaa111' }),
    undefined,
  );
  jd.online = false;
  const off = sendMessage(chrome, { type: 'checkJd', url: '127.0.0.1:3128' }, fromOptions, { timeout: 10_000 });
  await sleep(4000);
  assert.match((await off).error, /つながりません/);
});
