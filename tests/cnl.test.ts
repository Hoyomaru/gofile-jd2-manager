// JD2 へ送る（Click'n'Load）の決まりごと（src/utils/cnl.ts）のテスト。gofile-jd2 のテストから移したものを含む。
// 実行: npm test
import { test } from 'vitest';
import assert from 'node:assert/strict';
import {
  addHistory,
  addPassword,
  ago,
  flashgotBody,
  HISTORY_MAX,
  HISTORY_TTL,
  isLocalCnl,
  isSendableUrl,
  normalizeCnlUrl,
  packageDir,
  parseDirs,
  parseSendList,
  priorSends,
  PW_TTL,
  validHistory,
  validPasswords,
  validUnsent,
} from '@/utils/cnl';

const NOW = 1_800_000_000_000;
const DAY = 86_400_000;

// ---- 貼り付けた文から URL を取り出す ----

test('URL の後ろの記号（括弧・句読点）はコードに含めない', () => {
  for (const text of [
    '「https://gofile.io/d/AbC123」',
    '(https://gofile.io/d/AbC123)',
    'https://gofile.io/d/AbC123.',
    'ここ→https://gofile.io/d/AbC123です',
    '<https://gofile.io/d/AbC123>',
  ]) {
    assert.deepEqual(parseSendList(text).urls, ['https://gofile.io/d/AbC123'], text);
  }
});

test('カンマや読点で区切った複数の URL をすべて読む', () => {
  for (const text of [
    'https://gofile.io/d/AbC123,https://gofile.io/d/Def456',
    'https://gofile.io/d/AbC123、https://gofile.io/d/Def456',
  ]) {
    assert.deepEqual(parseSendList(text).urls, ['https://gofile.io/d/AbC123', 'https://gofile.io/d/Def456'], text);
  }
});

test('#file= 付きの URL はファイルだけにし、クエリやパスは落とす', () => {
  const text = [
    'https://gofile.io/d/AbC123#file=0f1e2d3c-aaaa-bbbb',
    'https://gofile.io/d/Def456/?x=1#file=zz9',
    'https://gofile.io/d/Ghi789?x=1#other',
  ].join('\n');
  assert.deepEqual(parseSendList(text).urls, [
    'https://gofile.io/d/AbC123#file=0f1e2d3c-aaaa-bbbb',
    'https://gofile.io/d/Def456#file=zz9',
    'https://gofile.io/d/Ghi789',
  ]);
});

test('ID だけの行は送り、URL として読めない行は数える。同じ URL は 1 つにまとめる', () => {
  assert.deepEqual(parseSendList('AbC123\nこれは URL ではない\n\n'), { urls: ['https://gofile.io/d/AbC123'], skipped: 1 });
  assert.deepEqual(parseSendList('https://gofile.io/d/AbC123\nhttps://gofile.io/d/AbC123/\nAbC123').urls, [
    'https://gofile.io/d/AbC123',
  ]);
});

test('送れる URL の形はフォルダと #file= 付きだけ（ページから届いた頼みを確かめる）', () => {
  assert.ok(isSendableUrl('https://gofile.io/d/AbC123'));
  assert.ok(isSendableUrl('https://gofile.io/d/AbC123#file=0f1e-2d3c'));
  for (const bad of [
    'https://gofile.io/d/AbC123?x=1',
    'https://evil.example/d/AbC123',
    'http://gofile.io/d/AbC123',
    'https://gofile.io/d/AbC123\nhttps://gofile.io/d/X',
    'https://gofile.io/d/',
    42,
  ]) {
    assert.ok(!isSendableUrl(bad), String(bad));
  }
});

// ---- 保存先・Click'n'Load の本文 ----

test('保存先の末尾に <jd:packagename> を、そのフォルダと同じ区切り文字で付ける', () => {
  const cases = [
    ['D:\\Downloads\\Gofile', 'D:\\Downloads\\Gofile\\<jd:packagename>'],
    ['D:\\Downloads\\Gofile\\', 'D:\\Downloads\\Gofile\\<jd:packagename>'],
    ['C:\\', 'C:\\<jd:packagename>'],
    ['\\\\nas\\share\\Gofile', '\\\\nas\\share\\Gofile\\<jd:packagename>'],
    ['/home/me/Downloads', '/home/me/Downloads/<jd:packagename>'],
    ['/Users/me/Downloads/', '/Users/me/Downloads/<jd:packagename>'],
    ['/', '/<jd:packagename>'],
    ['D:/Downloads', 'D:/Downloads/<jd:packagename>'],
    ['D:', 'D:/<jd:packagename>'],
    ['/home/me/<jd:packagename>-gofile', '/home/me/<jd:packagename>-gofile'],
  ];
  for (const [dir, want] of cases) assert.equal(packageDir(dir!), want, dir);
});

test('/flashgot の本文：開始方法・保存先・パスワード（URL と同じ行数）', () => {
  const urls = ['https://gofile.io/d/AbC123', 'https://gofile.io/d/Def456'];
  const page = 'https://gofile.io/d/AbC123';
  const b = flashgotBody(urls, { password: 'pw', dir: '/dl', autoStart: true }, page);
  assert.equal(b.get('urls'), urls.join('\n'));
  assert.equal(b.get('source'), page);
  assert.equal(b.get('referer'), page);
  assert.equal(b.get('autostart'), '1');
  assert.equal(b.get('dir'), '/dl/<jd:packagename>');
  assert.equal(b.get('dpass'), 'pw\npw');
  assert.equal(b.get('apass'), 'pw\npw');
  // 保存先が空・すぐ開始しない・パスワードなしなら、その欄は送らない
  const plain = flashgotBody(urls, { password: '', dir: '', autoStart: false }, page);
  assert.deepEqual([...plain.keys()].sort(), ['referer', 'source', 'urls']);
});

test('保存先の一覧：1 行に 1 つか | 区切り。空行と同じものは除く', () => {
  assert.deepEqual(parseDirs('D:\\A\n\n D:\\B | D:\\A \r\n'), ['D:\\A', 'D:\\B']);
  assert.deepEqual(parseDirs(['/a', '/b', '/a']), ['/a', '/b']);
  assert.deepEqual(parseDirs(undefined), []);
});

test("Click'n'Load の接続先を整える（空なら既定値、スキームを補う、http・https だけ）", () => {
  assert.equal(normalizeCnlUrl(''), 'http://127.0.0.1:9666');
  assert.equal(normalizeCnlUrl('127.0.0.1:9666/'), 'http://127.0.0.1:9666');
  assert.equal(normalizeCnlUrl('https://jd.example:9666'), 'https://jd.example:9666');
  assert.equal(normalizeCnlUrl('ftp://127.0.0.1:9666'), null);
  assert.equal(normalizeCnlUrl('http://'), null);
  assert.ok(isLocalCnl('http://localhost:9666'));
  assert.ok(!isLocalCnl('http://192.168.1.10:9666'));
});

// ---- 送信履歴 ----

test('履歴：同じ URL をまた送ったら時刻を新しくして先頭に移し、上限を超えた分は消す', () => {
  const h1 = addHistory([], ['https://gofile.io/d/A1111'], '/dl', NOW - 1000);
  const h2 = addHistory(h1, ['https://gofile.io/d/B2222', 'https://gofile.io/d/A1111'], '', NOW);
  assert.deepEqual(h2, [
    { url: 'https://gofile.io/d/B2222', at: NOW, dir: '' },
    { url: 'https://gofile.io/d/A1111', at: NOW, dir: '' },
  ]);
  const many = Array.from({ length: HISTORY_MAX + 5 }, (_, i) => `https://gofile.io/d/M${i}xxxx`);
  assert.equal(addHistory([], many, '', NOW).length, HISTORY_MAX);
});

test('履歴：90 日より古いものと壊れたものは読まない', () => {
  const raw = [
    { url: 'https://gofile.io/d/New111', at: NOW - DAY, dir: '' },
    { url: 'https://gofile.io/d/Old111', at: NOW - HISTORY_TTL - 1, dir: '' },
    { url: 1, at: NOW },
    null,
  ];
  assert.deepEqual(
    validHistory(raw, NOW).map((e) => e.url),
    ['https://gofile.io/d/New111'],
  );
  assert.deepEqual(validHistory('broken', NOW), []);
});

test('前に送ったもの：同じ URL・ファイルを含むフォルダ全体・フォルダの中のファイル', () => {
  const history = [
    { url: 'https://gofile.io/d/Fold11#file=f1', at: NOW - 2 * DAY, dir: '' },
    { url: 'https://gofile.io/d/Fold11#file=f2', at: NOW - DAY, dir: '' },
    { url: 'https://gofile.io/d/Whole1', at: NOW - 3 * DAY, dir: '' },
  ];
  assert.deepEqual(
    priorSends(
      [
        'https://gofile.io/d/Whole1',
        'https://gofile.io/d/Whole1#file=x',
        'https://gofile.io/d/Fold11',
        'https://gofile.io/d/New111',
      ],
      history,
    ),
    [
      { url: 'https://gofile.io/d/Whole1', at: NOW - 3 * DAY, why: 'same' },
      { url: 'https://gofile.io/d/Whole1#file=x', at: NOW - 3 * DAY, why: 'folder' },
      { url: 'https://gofile.io/d/Fold11', at: NOW - DAY, why: 'files', count: 2 },
    ],
  );
  assert.equal(ago(NOW - 30_000, NOW), '1 分以内');
  assert.equal(ago(NOW - 5 * 60_000, NOW), '5 分前');
  assert.equal(ago(NOW - 3 * 3_600_000, NOW), '3 時間前');
  assert.equal(ago(NOW - 2 * DAY, NOW), '2 日前');
});

// ---- 未送信・パスワード ----

test('未送信：取っておいてから 24 時間たった項目はパスワードだけを消し、URL などは残す', () => {
  const fresh = {
    id: 'a',
    at: NOW - 1000,
    urls: ['https://gofile.io/d/A1111'],
    password: 'p',
    dir: '',
    autoStart: true,
    page: '',
  };
  const old = { ...fresh, id: 'b', at: NOW - PW_TTL - 1 };
  const { list, expired } = validUnsent([fresh, old, { id: 'c', urls: [] }, null], NOW);
  assert.equal(expired, true);
  assert.deepEqual(list, [fresh, { ...old, password: '', passwordExpired: true }]);
  assert.deepEqual(validUnsent([fresh], NOW), { list: [fresh], expired: false });
});

test('ページで入れたパスワード：24 時間で忘れ、新しい順に上限まで残す', () => {
  const all = addPassword({}, ['code1', 'uuid-1', null, 'code1'], 'pw', NOW - PW_TTL - 1);
  const next = addPassword(all, ['code2'], 'pw2', NOW);
  assert.deepEqual(validPasswords(next, NOW), { code2: { p: 'pw2', t: NOW } });
  assert.deepEqual(validPasswords([], NOW), {});
});
