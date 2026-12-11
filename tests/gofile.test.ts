// utils/gofile.ts（Gofile の URL と画面の見分け方）と utils/tab-cleaner.ts（共通の決まりごと）のテスト。
// 実行: npm test
// Gofile の文言や URL の形が変わって utils/gofile.ts を直したら、ここに今の形の例を足してから直す。
import { test } from 'vitest';
import assert from 'node:assert/strict';
import * as gofile from '../src/utils/gofile';
import * as tabCleaner from '../src/utils/tab-cleaner';

test('contentIdFromUrl: /d/<id> から id を取り出す', () => {
  assert.equal(gofile.contentIdFromUrl('https://gofile.io/d/AbC123'), 'AbC123');
  assert.equal(gofile.contentIdFromUrl('https://www.gofile.io/d/AbC123'), 'AbC123');
  assert.equal(gofile.contentIdFromUrl('https://gofile.io/d/AbC123/'), 'AbC123');
  // クエリとハッシュは無視する
  assert.equal(gofile.contentIdFromUrl('https://gofile.io/d/AbC123?x=1'), 'AbC123');
  assert.equal(gofile.contentIdFromUrl('https://gofile.io/d/AbC123#file=f-1'), 'AbC123');
});

test('contentIdFromUrl: 大文字小文字を区別する', () => {
  assert.equal(gofile.contentIdFromUrl('https://gofile.io/d/abc123'), 'abc123');
  assert.notEqual(gofile.contentIdFromUrl('https://gofile.io/d/abc123'), 'ABC123');
});

test('contentIdFromUrl: 対象外は null', () => {
  for (const url of [
    null,
    '',
    'not a url',
    'http://gofile.io/d/AbC123', // https 以外
    'https://notgofile.io/d/AbC123',
    'https://gofile.io.example.com/d/AbC123',
    'https://gofile.io/',
    'https://gofile.io/d/',
    'https://gofile.io/d/AbC123/sub',
    'https://gofile.io/d/Ab-C123', // 記号入り
    'https://gofile.io/myProfile',
  ]) {
    assert.equal(gofile.contentIdFromUrl(url), null, String(url));
  }
});

test('タイトルの判定: 読み込み中・不存在', () => {
  assert.equal(gofile.isLoadingTitle('Files · Gofile'), true);
  assert.equal(gofile.isLoadingTitle('My Folder · Gofile'), false);
  assert.equal(gofile.isLoadingTitle(''), false);
  assert.equal(gofile.isLoadingTitle(undefined), false);
  assert.equal(gofile.isNotFoundTitle('Content not found · Gofile'), true);
  assert.equal(gofile.isNotFoundTitle('Files · Gofile'), false);
  assert.equal(gofile.isNotFoundTitle(null), false);
});

test('nameFromTitle: フォルダ名を取り出し、読み込み中・不存在は null', () => {
  assert.equal(gofile.nameFromTitle('My Folder · Gofile'), 'My Folder');
  assert.equal(gofile.nameFromTitle('  名前 あり  ·  Gofile  '), '名前 あり');
  assert.equal(gofile.nameFromTitle('Files · Gofile'), null);
  assert.equal(gofile.nameFromTitle('Content not found · Gofile'), null);
  assert.equal(gofile.nameFromTitle(''), null);
  assert.equal(gofile.nameFromTitle(undefined), null);
  // 「Files」で始まるだけのフォルダ名は名前として扱う
  assert.equal(gofile.nameFromTitle('Files 2024 · Gofile'), 'Files 2024');
});

test('parseGofileList: URL・https:// なし・ID だけの行を読み取り、同じものは 1 つにする', () => {
  const text = [
    'https://gofile.io/d/AbC123',
    'gofile.io/d/XyZ789',
    'www.gofile.io/d/Www111',
    'Qwe456',
    'https://gofile.io/d/AbC123?foo=bar', // 重複（クエリは捨てる）
    '',
    '   ',
  ].join('\n');
  assert.deepEqual(gofile.parseGofileList(text), {
    urls: [
      'https://gofile.io/d/AbC123',
      'https://gofile.io/d/XyZ789',
      'https://gofile.io/d/Www111',
      'https://gofile.io/d/Qwe456',
    ],
    skipped: 0,
  });
});

test('parseGofileList: #file= は残し、別のファイルは別の URL として扱う', () => {
  const r = gofile.parseGofileList('https://gofile.io/d/AbC123#file=f-1\nhttps://gofile.io/d/AbC123#file=f-2');
  assert.deepEqual(r.urls, ['https://gofile.io/d/AbC123#file=f-1', 'https://gofile.io/d/AbC123#file=f-2']);
});

test('parseGofileList: 1 行に複数・文の中の URL も拾う', () => {
  const r = gofile.parseGofileList('前半 https://gofile.io/d/Aaa111 と https://gofile.io/d/Bbb222 です');
  assert.deepEqual(r.urls, ['https://gofile.io/d/Aaa111', 'https://gofile.io/d/Bbb222']);
  assert.equal(r.skipped, 0);
});

test('parseGofileList: 単語・短い語・別のドメインは拾わず、読めなかった行を数える', () => {
  const r = gofile.parseGofileList(
    ['Download', 'Mirror', 'ab12', 'notgofile.io/d/AbC123', 'https://example.com/d/AbC123'].join('\r\n'),
  );
  assert.deepEqual(r.urls, []);
  assert.equal(r.skipped, 5);
});

test('parseGofileList: bareIds: false なら ID だけの行は拾わない', () => {
  const r = gofile.parseGofileList('Qwe456\nhttps://gofile.io/d/AbC123', { bareIds: false });
  assert.deepEqual(r.urls, ['https://gofile.io/d/AbC123']);
  assert.equal(r.skipped, 1);
});

test('parseGofileList: 末尾の / やクエリの後ろに区切り文字で続けた URL も拾う', () => {
  for (const [label, text] of <[string, string][]>[
    ['/ と ,', 'https://gofile.io/d/Aaa111/,https://gofile.io/d/Bbb222'],
    ['クエリと 、', 'https://gofile.io/d/Aaa111?x=1、https://gofile.io/d/Bbb222'],
    ['/ と 、', 'https://gofile.io/d/Aaa111/、https://gofile.io/d/Bbb222'],
    ['/ と https:// なし', 'https://gofile.io/d/Aaa111/,gofile.io/d/Bbb222'],
    ['クエリと全角スペース', 'https://gofile.io/d/Aaa111?x=1　https://gofile.io/d/Bbb222'],
  ]) {
    assert.deepEqual(gofile.parseGofileList(text).urls, ['https://gofile.io/d/Aaa111', 'https://gofile.io/d/Bbb222'], label);
  }
  // クエリの後ろの #file= は今までどおり残す
  assert.deepEqual(gofile.parseGofileList('https://gofile.io/d/Aaa111?x=1#file=f-1').urls, [
    'https://gofile.io/d/Aaa111#file=f-1',
  ]);
});

test('parseGofileList: スキームとホスト名の大文字小文字は問わない（ID とパスは区別する）', () => {
  const r = gofile.parseGofileList(
    ['Gofile.io/d/Aaa111', 'HTTPS://GOFILE.IO/d/Bbb222', 'https://Www.Gofile.io/d/Ccc333'].join('\n'),
  );
  assert.deepEqual(r.urls, ['https://gofile.io/d/Aaa111', 'https://gofile.io/d/Bbb222', 'https://gofile.io/d/Ccc333']);
  // パスの /d/ は contentIdFromUrl と同じく小文字だけ
  assert.deepEqual(gofile.parseGofileList('https://gofile.io/D/Aaa111').urls, []);
});

test('parseGofileList: 出す URL はどれも contentIdFromUrl で読める', () => {
  const text = [
    'https://gofile.io/d/Aaa111/,https://gofile.io/d/Bbb222',
    'HTTPS://GOFILE.IO/d/Ccc333?x=1#file=f-1',
    'Ddd444',
    '文中 gofile.io/d/Eee555。',
  ].join('\n');
  const { urls } = gofile.parseGofileList(text);
  assert.equal(urls.length, 5);
  for (const u of urls) assert.ok(gofile.contentIdFromUrl(u), u);
});

test('parseGofileList: 空・null でも落ちない', () => {
  assert.deepEqual(gofile.parseGofileList(''), { urls: [], skipped: 0 });
  assert.deepEqual(gofile.parseGofileList(null), { urls: [], skipped: 0 });
});

// ---- probe（ページの判定）----
// ページの中で動く関数なので、使う分だけの document を作り物で用意する
interface FakePage {
  title?: string;
  bodyText?: string;
  h1s?: string[];
  password?: boolean;
}
function withDocument<T>({ title = '', bodyText = '', h1s = [], password = false }: FakePage, fn: () => T): T {
  const g = globalThis as { document?: unknown };
  const saved = g.document;
  g.document = {
    title,
    body: { innerText: bodyText },
    querySelectorAll: (sel: string) => (sel === 'main h1' ? h1s.map((t) => ({ textContent: t })) : []),
    querySelector: (sel: string) => (sel === 'form[data-fm="password"]' && password ? {} : null),
  };
  try {
    return fn();
  } finally {
    if (saved === undefined) delete g.document;
    else g.document = saved;
  }
}

test('probe: 不存在はタイトルと見出しの両方が合ったときだけ', () => {
  const notFound = { title: 'Content not found · Gofile', h1s: [' This content does not exist '] };
  assert.equal(withDocument(notFound, gofile.probe), 'notFound');
  assert.equal(withDocument({ ...notFound, h1s: [] }, gofile.probe), null);
  assert.equal(withDocument({ ...notFound, title: 'Files · Gofile' }, gofile.probe), null);
});

test('probe: Too many requests だけのページ', () => {
  assert.equal(withDocument({ bodyText: 'Too many requests' }, gofile.probe), 'tooMany');
  assert.equal(withDocument({ bodyText: '  too many requests.\n' }, gofile.probe), 'tooMany');
  // ほかの文が混ざっていれば違う
  assert.equal(withDocument({ bodyText: 'Too many requests. Please wait' }, gofile.probe), null);
});

test('probe: パスワードの入力待ち', () => {
  assert.equal(withDocument({ title: 'Files · Gofile', password: true }, gofile.probe), 'password');
  assert.equal(withDocument({ title: 'My Folder · Gofile' }, gofile.probe), null);
});

test('tabCleaner: 既定値と上限', () => {
  assert.equal(tabCleaner.QUEUE_MAX, 2000);
  assert.deepEqual([...tabCleaner.OPEN_LIMITS], [0, 5, 10, 20]);
  assert.deepEqual(tabCleaner.DEFAULTS, {
    autoNotFound: true,
    autoDedupe: true,
    autoRetry: true,
    autoDone: true,
    jdApiUrl: 'http://127.0.0.1:3128',
    retentionDays: 7,
    openLimit: 0,
    cnlUrl: 'http://127.0.0.1:9666',
    cnlAutoStart: true,
    cnlCloseTab: false,
    cnlDirs: [],
    cnlAutoResend: true,
    cnlWarnDup: true,
  });
  assert.ok(tabCleaner.DONE_MAX > 0);
  assert.ok(tabCleaner.RETRY_MAX > 0);
});

test('withinRetention: 日数を過ぎた履歴を除き、0 なら全部残す', () => {
  const now = Date.now();
  const day = 86_400_000;
  const log = [
    { at: now - 1 * day, url: 'a' },
    { at: now - 6 * day, url: 'b' },
    { at: now - 8 * day, url: 'c' },
  ];
  assert.deepEqual(
    tabCleaner.withinRetention(log, 7).map((e) => e.url),
    ['a', 'b'],
  );
  assert.deepEqual(
    tabCleaner.withinRetention(log, 0).map((e) => e.url),
    ['a', 'b', 'c'],
  );
});

test('isDone: 自分のキーだけを見て、プロトタイプにある名前は済みにしない', () => {
  const done = { AbC123: 1 };
  assert.equal(tabCleaner.isDone(done, 'AbC123'), true);
  assert.equal(tabCleaner.isDone(done, 'abc123'), false);
  for (const id of ['constructor', 'toString', 'valueOf', 'hasOwnProperty', 'isPrototypeOf']) {
    assert.equal(tabCleaner.isDone(done, id), false, id);
  }
  assert.equal(tabCleaner.isDone(undefined, 'AbC123'), false);
});

// ---- まとめて開いた結果の文（ポップアップと右クリックの知らせで同じものを使う）----
const skipped = (s: Partial<Record<'open' | 'queued' | 'notFound' | 'done' | 'full', number>>) => ({
  open: 0,
  queued: 0,
  notFound: 0,
  done: 0,
  full: 0,
  ...s,
});
test('openResultText: 待ち行列に入れた数・飛ばした数・読めなかった行を 1 文にする', () => {
  assert.equal(
    tabCleaner.openResultText({ queued: 2, skipped: skipped({ open: 1, done: 3 }), unreadable: 1 }),
    '2 件を待ち行列に入れました。飛ばした分：開いている 1・済み 3。読み取れなかった行 1 件',
  );
  assert.equal(
    tabCleaner.openResultText({ queued: 0, skipped: skipped({ notFound: 2 }), unreadable: 0 }),
    '開くものはありませんでした。飛ばした分：不存在 2',
  );
  assert.equal(
    tabCleaner.openResultText({ queued: 1, skipped: skipped({ queued: 2, full: 5 }), unreadable: 0 }),
    '1 件を待ち行列に入れました。飛ばした分：待ち行列にある 2・上限（2000 件）を超えた 5',
  );
  assert.equal(tabCleaner.openResultText({ error: 'x' }), '開けませんでした（x）。');
  assert.match(tabCleaner.openResultText(null), /応答がありません/);
});

// ---- 済みの記録の書き出し・読み込み ----
test('済みの記録: 書き出した形をそのまま読み込める', () => {
  const done = { AbC123: 1_700_000_000_000, Xyz789: 1_700_000_000_500 };
  const file = JSON.parse(JSON.stringify(tabCleaner.makeDoneExport(done, 1_800_000_000_000)));
  assert.equal(file.format, 'gofile-tab-cleaner/done');
  assert.equal(file.count, 2);
  assert.deepEqual(tabCleaner.parseDoneExport(file), { done, invalid: 0 });
  // 中身だけの形（{ contentId: 時刻 }）も受け付ける
  assert.deepEqual(tabCleaner.parseDoneExport(done), { done, invalid: 0 });
});

test('済みの記録: ID と時刻の形が違うものは数えて捨て、知らない形は null', () => {
  const r = tabCleaner.parseDoneExport(
    JSON.parse(
      '{"format":"gofile-tab-cleaner/done","version":1,"done":{"Ok1234":1,"bad-id":2,"__proto__":3,"NoTime1":"x","Neg111":-1}}',
    ),
  );
  assert.deepEqual(r, { done: { Ok1234: 1 }, invalid: 4 });
  assert.equal(Object.getPrototypeOf(r!.done), Object.prototype);
  for (const v of [
    null,
    1,
    'x',
    [],
    { format: 'other/thing', done: {} },
    { format: 'gofile-tab-cleaner/done', version: 2, done: {} },
  ]) {
    assert.equal(tabCleaner.parseDoneExport(v), null, JSON.stringify(v));
  }
});

test('済みの記録: 合わせる時は新しい時刻を残し、上限を超えたら古いものから消す', () => {
  const r = tabCleaner.mergeDone({ Aaa111: 5, Bbb222: 5 }, { Bbb222: 9, Ccc333: 1, Aaa111: 1 }, 2);
  assert.deepEqual(r, { done: { Bbb222: 9, Aaa111: 5 }, added: 1, updated: 1 });
});
