// JD2 へ送る（src/background/send.ts）のテスト。Gofile のページの中の画面がブリッジを通して送る頼みを、
// background に直接送って確かめる。chrome API は tests/fake-chrome.ts、JD2（Click'n'Load とローカル API）は createFakeJd の作り物。
// 実行: npm test
import { test, beforeEach, vi } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createFakeChrome, createFakeJd, sendMessage } from './fake-chrome';

const chrome = createFakeChrome();
(globalThis as { chrome?: unknown }).chrome = chrome;
const jd = createFakeJd();
globalThis.fetch = jd.fetch as typeof fetch;
const root = path.join(import.meta.dirname, '..');

vi.useFakeTimers({
  shouldAdvanceTime: true,
  advanceTimeDelta: 1,
  toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate', 'Date'],
});
const sleep = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const waitFor = async (cond: () => boolean, ms = 3000) => {
  for (let t = 0; t < ms && !cond(); t += 10) await sleep(10);
  assert.ok(cond(), '待っても変わりませんでした');
};

// Gofile のページ（タブ 7）の content script から届いた形にする
const PAGE = 'https://gofile.io/d/AbC123';
const fromPage = { tab: { id: 7, url: PAGE }, url: PAGE, id: 'test-extension-id' };
const send = (msg: Record<string, unknown>, sender: Record<string, unknown> = fromPage) =>
  sendMessage(chrome, { type: 'cnlSend', ...msg }, sender, { timeout: 120_000 });
const local = () => chrome.storage.local.data as Record<string, any>;

let loaded: Promise<void> | undefined;
beforeEach(async () => {
  loaded ??= import('../src/entrypoints/background').then((m) => {
    m.default.main();
  });
  await loaded;
  await sleep(300);
  for (const area of ['sync', 'local', 'session'] as const) chrome.storage[area].clear();
  // 落とし終えるのを見届けない（送れたらすぐ済みにする）
  chrome.storage.sync.data.jdApiUrl = '';
  chrome._state.tabs.length = 0;
  chrome._state.tabs.push({
    id: 7,
    windowId: 1,
    url: PAGE,
    title: 'AbC123 · Gofile',
    active: true,
    pinned: false,
    status: 'complete',
  });
  chrome._state.tabMessages.length = 0;
  chrome._state.grantedOrigins.clear();
  chrome.alarms.names.clear();
  jd.reset();
  jd.online = true;
});

test('送れたら：設定の開始方法と保存先で /flashgot に送り、履歴に残し、済みにする', async () => {
  chrome.storage.sync.data.cnlDirs = ['D:\\dl'];
  const r = await send({ urls: [PAGE, 'https://gofile.io/d/Part11#file=f1'], password: 'pw', dir: 'D:\\dl', autoStart: true });
  assert.deepEqual(r, { ok: true });
  assert.equal(jd.flashgot.length, 1);
  const body = jd.flashgot[0]!;
  assert.equal(body.get('urls'), `${PAGE}\nhttps://gofile.io/d/Part11#file=f1`);
  assert.equal(body.get('dir'), 'D:\\dl\\<jd:packagename>');
  assert.equal(body.get('autostart'), '1');
  assert.equal(body.get('dpass'), 'pw\npw');
  assert.equal(body.get('source'), PAGE);
  assert.deepEqual(
    local().sendHistory.map((e: { url: string }) => e.url),
    [PAGE, 'https://gofile.io/d/Part11#file=f1'],
  );
  // #file= 付きは済みにしない（残りのファイルを取りに戻れるように）。送ったタブ自身は閉じない
  await waitFor(() => !!local().done);
  assert.deepEqual(Object.keys(local().done), ['AbC123']);
  await sleep(2000);
  assert.deepEqual(
    chrome._state.tabs.map((t) => t.id),
    [7],
  );
});

test('「送れたらタブを閉じる」：送れたら少しあとに送ったタブを閉じる', async () => {
  assert.deepEqual(await send({ urls: [PAGE], closeTab: true }), { ok: true });
  assert.equal(chrome._state.tabs.length, 1);
  await waitFor(() => chrome._state.tabs.length === 0);
});

test('JD2 に接続できない時は未送信に取っておき、自動の送り直しのアラームを掛ける', async () => {
  jd.cnlOnline = false;
  assert.deepEqual(await send({ urls: [PAGE], password: 'pw', dir: '/dl' }), { queued: true });
  assert.equal(local().unsent.length, 1);
  assert.deepEqual(
    { ...local().unsent[0], id: '', at: 0 },
    { id: '', at: 0, urls: [PAGE], password: 'pw', dir: '/dl', autoStart: false, page: PAGE },
  );
  assert.equal(local().sendHistory, undefined);
  assert.ok(chrome.alarms.names.has('cnlResend'));
  // 同じものをもう一度送っても重ねない
  await send({ urls: [PAGE], password: 'pw', dir: '/dl' });
  assert.equal(local().unsent.length, 1);
});

test('JD2 が断った時は取っておかずに理由を返す', async () => {
  jd.flashgotReply = { status: 200, text: 'failed\n' };
  assert.deepEqual(await send({ urls: [PAGE] }), { error: 'failed' });
  jd.flashgotReply = { status: 500, text: '' };
  assert.deepEqual(await send({ urls: [PAGE] }), { error: 'HTTP 500' });
  assert.equal(local().unsent, undefined);
  assert.equal(local().sendHistory, undefined);
});

test('ページから届いた頼みは確かめる：Gofile 以外の URL・Gofile 以外のページからは送らない', async () => {
  assert.deepEqual(await send({ urls: ['https://evil.example/d/AbC123'] }), { error: '送れる Gofile の URL ではありません' });
  assert.deepEqual(await send({ urls: [] }), { error: '送れる Gofile の URL ではありません' });
  const other = { tab: { id: 9, url: 'https://evil.example/' }, url: 'https://evil.example/' };
  assert.equal(await send({ urls: [PAGE] }, other), undefined);
  assert.equal(jd.flashgot.length, 0);
});

test('自動の送り直し：JD2 が起動したら古い順に送り、開いている Gofile のタブに知らせる', async () => {
  jd.cnlOnline = false;
  await send({ urls: [PAGE] });
  await send({ urls: ['https://gofile.io/d/Def456'] });
  jd.cnlOnline = true;
  chrome.alarms.onAlarm.emit({ name: 'cnlResend' });
  await waitFor(() => !local().unsent && chrome._state.tabMessages.length > 0);
  assert.deepEqual(
    jd.flashgot.map((b) => b.get('urls')),
    [PAGE, 'https://gofile.io/d/Def456'],
  );
  assert.deepEqual(chrome._state.tabMessages[0], {
    tabId: 7,
    msg: {
      type: 'cnlNotice',
      message: 'JDownloader 2 が起動したので、未送信だった 2 件の URL を JDownloader 2 へ送りました',
      level: 'success',
    },
  });
  assert.equal(local().sendHistory.length, 2);
  // 送るものがなくなったので、アラームを外す
  assert.ok(!chrome.alarms.names.has('cnlResend'));
});

test('自動の送り直し：JD2 がまだ起動していなければ何もせず、知らせない', async () => {
  jd.cnlOnline = false;
  await send({ urls: [PAGE] });
  chrome.alarms.onAlarm.emit({ name: 'cnlResend' });
  await sleep(500);
  assert.equal(local().unsent.length, 1);
  assert.equal(chrome._state.tabMessages.length, 0);
  assert.ok(chrome.alarms.names.has('cnlResend'));
});

test('送り直して JD2 が断った項目は失敗の印を付けて残し、自動では送らない。手動の「送り直す」では送る', async () => {
  jd.cnlOnline = false;
  await send({ urls: [PAGE] });
  jd.cnlOnline = true;
  jd.flashgotReply = { status: 200, text: 'failed' };
  const r1 = await sendMessage(chrome, { type: 'cnlResend' }, fromPage);
  assert.equal(r1.level, 'error');
  assert.match(r1.message, /残りの 1 件を送れませんでした: failed（JD2 が受け付けなかった項目は自動では送り直しません/);
  assert.equal(local().unsent[0].failed.message, 'failed');
  assert.ok(!chrome.alarms.names.has('cnlResend'));

  jd.flashgot = [];
  chrome.alarms.onAlarm.emit({ name: 'cnlResend' });
  await sleep(300);
  assert.equal(jd.flashgot.length, 0);

  jd.flashgotReply = { status: 200, text: '' };
  const r2 = await sendMessage(chrome, { type: 'cnlResend' }, fromPage);
  assert.deepEqual(r2, { message: '未送信だった 1 件の URL を JDownloader 2 へ送りました', level: 'success' });
  assert.equal(local().unsent, undefined);
});

test('送り直している間は、もう一度の「送り直す」を受け付けない', async () => {
  jd.cnlOnline = false;
  await send({ urls: [PAGE] });
  jd.cnlOnline = true;
  let open!: () => void;
  jd.flashgotGate = new Promise((r) => {
    open = r;
  });
  const first = sendMessage(chrome, { type: 'cnlResend' }, fromPage, { timeout: 120_000 });
  await waitFor(() => jd.flashgot.length === 1);
  const second = await sendMessage(chrome, { type: 'cnlResend' }, fromPage);
  assert.deepEqual(second, { message: '未送信を送り直しているところです。少し待ってください', level: 'warning' });
  open();
  assert.equal((await first).level, 'success');
  assert.equal(jd.flashgot.length, 1);
});

test('未送信の破棄（1 件・すべて）と、送信履歴を消す', async () => {
  jd.cnlOnline = false;
  await send({ urls: [PAGE] });
  await send({ urls: ['https://gofile.io/d/Def456', 'https://gofile.io/d/Ghi789'] });
  const id = local().unsent[0].id;
  assert.deepEqual(await sendMessage(chrome, { type: 'cnlDropUnsent', id }, fromPage), { count: 1 });
  assert.equal(local().unsent.length, 1);
  assert.deepEqual(await sendMessage(chrome, { type: 'cnlClearUnsent' }, fromPage), { count: 2 });
  assert.equal(local().unsent, undefined);
  assert.ok(!chrome.alarms.names.has('cnlResend'));

  jd.cnlOnline = true;
  await send({ urls: [PAGE] });
  assert.equal(local().sendHistory.length, 1);
  await sendMessage(chrome, { type: 'cnlClearHistory' }, fromPage);
  assert.equal(local().sendHistory, undefined);
});

test('ページで入れたパスワードを覚える（Gofile のページからだけ）', async () => {
  await sendMessage(chrome, { type: 'cnlPassword', ids: ['AbC123', 'uuid-1', null], password: 'pw' }, fromPage);
  assert.deepEqual(Object.keys(local().pagePasswords).sort(), ['AbC123', 'uuid-1']);
  assert.equal(local().pagePasswords.AbC123.p, 'pw');
});

test('覚えているパスワードは ID だけで送れる。入れてすぐ送っても渡り、つながらない時は未送信に残る', async () => {
  const remembered = sendMessage(chrome, { type: 'cnlPassword', ids: ['AbC123'], password: 'secret-1' }, fromPage);
  assert.deepEqual(await send({ urls: [PAGE], passwordId: 'AbC123' }), { ok: true });
  await remembered;
  assert.equal(jd.flashgot[0]!.get('dpass'), 'secret-1');

  // 手で入れたものがあればそちら。知らない ID・期限切れは渡さない
  await send({ urls: [PAGE], passwordId: 'AbC123', password: 'typed' });
  assert.equal(jd.flashgot[1]!.get('dpass'), 'typed');
  await send({ urls: [PAGE], passwordId: 'constructor' });
  assert.equal(jd.flashgot[2]!.get('dpass'), null);

  jd.cnlOnline = false;
  assert.deepEqual(await send({ urls: [PAGE], passwordId: 'AbC123' }), { queued: true });
  assert.equal(local().unsent[0].password, 'secret-1');

  jd.cnlOnline = true;
  local().pagePasswords.AbC123.t = Date.now() - 86_400_000;
  await send({ urls: [PAGE], passwordId: 'AbC123' });
  assert.equal(jd.flashgot.at(-1)!.get('dpass'), null);
});

test('ほかの PC の JD2 は、許可をもらうまで呼ばない', async () => {
  chrome.storage.sync.data.cnlUrl = 'http://192.168.1.10:9666';
  const r = await send({ urls: [PAGE] });
  assert.match(r.error, /192\.168\.1\.10:9666 の JD2 を呼ぶ許可がありません/);
  assert.equal(jd.flashgot.length, 0);
  chrome._state.grantedOrigins.add('http://192.168.1.10:9666/*');
  assert.deepEqual(await send({ urls: [PAGE] }), { ok: true });
  // その PC へのリクエストからも Origin を外す
  const rule = chrome.declarativeNetRequest.sessionRules[0] as unknown as { condition: { requestDomains: string[] } };
  assert.ok(rule.condition.requestDomains.includes('192.168.1.10'));
});

test('つながるか確かめる：ページからは設定の接続先、設定の画面からは渡した接続先', async () => {
  assert.deepEqual(await sendMessage(chrome, { type: 'cnlCheck' }, fromPage), { version: '48637' });
  const options = { url: 'chrome-extension://test-extension-id/options.html' };
  assert.deepEqual(await sendMessage(chrome, { type: 'cnlCheck', url: '127.0.0.1:9666' }, options), { version: '48637' });
  jd.cnlOnline = false;
  const r = await sendMessage(chrome, { type: 'cnlCheck' }, fromPage);
  assert.match(r.error, /接続できません/);
});

test('ページの ⚙ で設定の画面を開く', async () => {
  const before = chrome._state.optionsOpened;
  assert.deepEqual(await sendMessage(chrome, { type: 'openOptions' }, fromPage), {});
  assert.equal(chrome._state.optionsOpened, before + 1);
});

test('送信履歴・未送信・パスワードを書くのは send.ts だけ。ブリッジとページの中の画面は storage に書かない', () => {
  const dirs = ['src/background', 'src/entrypoints', 'src/page'];
  const files = dirs.flatMap((d) =>
    fs
      .readdirSync(path.join(root, d), { recursive: true, withFileTypes: true })
      .filter((f) => f.isFile() && /\.ts$/.test(f.name))
      .map((f) => path.join(f.parentPath, f.name)),
  );
  const owner = path.join(root, 'src/background/send.ts');
  for (const file of files.filter((f) => f !== owner)) {
    const src = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(src, /storage\.local\.(set|remove)\(\s*(\{\s*)?['"]?(sendHistory|unsent|pagePasswords)\b/, file);
  }
  for (const file of ['src/entrypoints/jd2-bridge.content.ts', 'src/page/jd2-page.ts', 'src/page/bridge-client.ts']) {
    assert.doesNotMatch(fs.readFileSync(path.join(root, file), 'utf8'), /storage\.(local|sync)\.(set|remove|clear)\b/, file);
  }
});
