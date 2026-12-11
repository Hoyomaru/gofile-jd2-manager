// JD2 で落とし終えたかの判定（src/utils/jd2.ts）のテスト。
// 実行: npm test
import { test } from 'vitest';
import assert from 'node:assert/strict';
import {
  MISSING_CHECKS,
  NOT_SEEN_MS,
  PENDING_MAX_MS,
  checkJdUrl,
  decidePending,
  finishedBeforeMissing,
  jdContentId,
  jdLinkState,
  linksByContent,
  type JdLink,
  type PendingEntry,
} from '@/utils/jd2';

const T0 = 1_700_000_000_000;
const MIN = 60_000;
const url = (id: string) => `https://gofile.io/d/${id}`;
const fin = (uuid: number, size = 100): JdLink => ({
  uuid,
  url: url('Aaa111'),
  finished: true,
  bytesLoaded: size,
  bytesTotal: size,
  statusIconKey: 'true',
});
const active = (uuid: number, loaded = 10, extra: Partial<JdLink> = {}): JdLink => ({
  uuid,
  url: url('Aaa111'),
  finished: false,
  running: true,
  speed: 0,
  bytesLoaded: loaded,
  bytesTotal: 100,
  ...extra,
});
const fresh = (): PendingEntry => ({ sentAt: T0, links: {} });

// 見張りを何回か進める（steps：その回の一覧。grabbed はリンクグラバーの数）
function run(steps: { downloads: JdLink[]; grabbed?: number; at: number }[], entry = fresh()) {
  let e = entry;
  let verdict = 'wait';
  for (const s of steps) {
    const r = decidePending(e, s.downloads, s.grabbed ?? 0, s.at);
    verdict = r.verdict;
    e = r.next;
    if (verdict !== 'wait') break;
  }
  return { verdict, entry: e };
}

// ---- リンクの状態 ----
test('jdLinkState: 完了・途中で切れた・失敗・止められた・動いている', () => {
  assert.equal(jdLinkState(fin(1)), 'done');
  assert.equal(jdLinkState({ ...fin(1), statusIconKey: undefined }), 'done');
  assert.equal(jdLinkState({ ...fin(1), bytesLoaded: 50 }), 'truncated');
  assert.equal(jdLinkState({ ...fin(1), bytesTotal: -1, bytesLoaded: 50 }), 'done'); // 大きさが分からない
  assert.equal(jdLinkState({ ...fin(1), statusIconKey: 'false' }), 'failed');
  assert.equal(jdLinkState(active(1, 10, { statusIconKey: 'false' })), 'failed');
  assert.equal(jdLinkState(active(1, 10, { enabled: false })), 'held');
  assert.equal(jdLinkState(active(1, 10, { skipped: true })), 'held');
  assert.equal(jdLinkState(active(1)), 'active');
});

// ---- コンテンツとの結び付け ----
test('jdContentId: Gofile のフォルダの URL から ID を取る（directhttp:// 付きも）', () => {
  assert.equal(jdContentId('https://gofile.io/d/Aaa111'), 'Aaa111');
  assert.equal(jdContentId('directhttp://https://gofile.io/d/Aaa111'), 'Aaa111');
  assert.equal(jdContentId('https://store1.gofile.io/download/x/file.zip'), null);
  assert.equal(jdContentId(undefined), null);
});

test('linksByContent: ID ごとにまとめ、Gofile でないリンクは入れない', () => {
  const m = linksByContent([
    { uuid: 1, url: url('Aaa111') },
    { uuid: 2, url: 'https://example.com/a.zip' },
    { uuid: 3, url: url('Bbb222') },
    { uuid: 4, url: url('Aaa111') },
    { uuid: 5 },
  ]);
  assert.deepEqual([...m.keys()], ['Aaa111', 'Bbb222']);
  assert.deepEqual(
    m.get('Aaa111')?.map((l) => l.uuid),
    [1, 4],
  );
});

// ---- 済みにする ----
test('decidePending: 全部完了して、前の回と数が同じなら済み（最初に見た回は待つ）', () => {
  const r1 = decidePending(fresh(), [fin(1), fin(2)], 0, T0 + MIN);
  assert.equal(r1.verdict, 'wait');
  assert.equal(r1.next.seenAt, T0 + MIN);
  const r2 = decidePending(r1.next, [fin(1), fin(2)], 0, T0 + 2 * MIN);
  assert.equal(r2.verdict, 'done');
});

test('decidePending: 動いている・止められた・失敗・途中で切れたリンクがあれば待つ', () => {
  for (const other of [
    active(2),
    active(2, 10, { enabled: false }),
    { ...fin(2), statusIconKey: 'false' },
    { ...fin(2), bytesLoaded: 5 },
  ]) {
    const r = run([
      { downloads: [fin(1), other], at: T0 + MIN },
      { downloads: [fin(1), other], at: T0 + 2 * MIN },
      { downloads: [fin(1), other], at: T0 + 3 * MIN },
    ]);
    assert.equal(r.verdict, 'wait', JSON.stringify(other));
  }
});

test('decidePending: リンクグラバーに残りがある間は待つ', () => {
  const r = run([
    { downloads: [fin(1)], grabbed: 1, at: T0 + MIN },
    { downloads: [fin(1)], grabbed: 1, at: T0 + 2 * MIN },
  ]);
  assert.equal(r.verdict, 'wait');
});

test('decidePending: リンクが増えた回は待つ（JD2 がまだ足している途中かもしれない）', () => {
  const r = run([
    { downloads: [fin(1)], at: T0 + MIN },
    { downloads: [fin(1), fin(2)], at: T0 + 2 * MIN },
  ]);
  assert.equal(r.verdict, 'wait');
  assert.equal(decidePending(r.entry, [fin(1), fin(2)], 0, T0 + 3 * MIN).verdict, 'done');
});

// ---- 一覧に出てこない ----
test('decidePending: 一度も一覧に出ないまま 10 分たったら外す（済みにしない）', () => {
  assert.equal(decidePending(fresh(), [], 0, T0 + NOT_SEEN_MS - 1).verdict, 'wait');
  assert.equal(decidePending(fresh(), [], 0, T0 + NOT_SEEN_MS).verdict, 'drop');
});

test('decidePending: リンクグラバーにある間は 10 分を過ぎても待つ', () => {
  const r = run([
    { downloads: [], grabbed: 3, at: T0 + MIN },
    { downloads: [], grabbed: 3, at: T0 + NOT_SEEN_MS + MIN },
  ]);
  assert.equal(r.verdict, 'wait');
});

// ---- 途中で一覧から消えた ----
test('decidePending: 完了を見届けた後に消えた（JD2 の「完了したら削除」）は、そのまま済み', () => {
  const r = run([
    { downloads: [fin(1), fin(2)], at: T0 + MIN },
    { downloads: [], at: T0 + 2 * MIN },
  ]);
  assert.equal(r.verdict, 'done');
});

test('decidePending: 1 つずつ消えても、全部完了なら済み', () => {
  const r = run([
    { downloads: [fin(1), active(2, 90)], at: T0 + MIN },
    { downloads: [active(2, 95)], at: T0 + 2 * MIN },
    { downloads: [fin(2)], at: T0 + 3 * MIN },
    { downloads: [], at: T0 + 4 * MIN },
  ]);
  assert.equal(r.verdict, 'done');
});

test(`decidePending: 完了前に消えたリンクは、${MISSING_CHECKS} 回続けて消えていたら量で判断する`, () => {
  // 最後に見た速さなら、消えるまでに受け取れた → 済み
  const fast = run([
    { downloads: [active(1, 90, { speed: 10 })], at: T0 + MIN },
    { downloads: [active(1, 95, { speed: 10 })], at: T0 + 2 * MIN },
    { downloads: [], at: T0 + 3 * MIN },
    { downloads: [], at: T0 + 4 * MIN },
  ]);
  assert.equal(fast.verdict, 'done');
  // 止まっていた（手で消した）→ 外す（済みにしない）
  const stopped = run([
    { downloads: [active(1, 10)], at: T0 + MIN },
    { downloads: [active(1, 10)], at: T0 + 2 * MIN },
    { downloads: [], at: T0 + 3 * MIN },
    { downloads: [], at: T0 + 4 * MIN },
  ]);
  assert.equal(stopped.verdict, 'drop');
});

test('decidePending: 1 回だけ一覧が空で返っても（JD2 の起動直後など）、また出てくれば続ける', () => {
  const r = run([
    { downloads: [active(1, 10)], at: T0 + MIN },
    { downloads: [], at: T0 + 2 * MIN },
    { downloads: [active(1, 20)], at: T0 + 3 * MIN },
  ]);
  assert.equal(r.verdict, 'wait');
  assert.equal(r.entry.missing, undefined);
  assert.equal(decidePending(r.entry, [fin(1)], 0, T0 + 4 * MIN).verdict, 'done');
});

test('decidePending: 7 日を超えたら外す', () => {
  const r = run([{ downloads: [active(1)], at: T0 + MIN }]);
  assert.equal(decidePending(r.entry, [active(1)], 0, T0 + PENDING_MAX_MS + 1).verdict, 'drop');
});

test('finishedBeforeMissing: 完了していた・量が足りる・速さで届く → true、大きさが分からない → false', () => {
  const seen = { bytes: 50, total: 100, speed: 0, at: T0, running: true, done: false };
  assert.equal(finishedBeforeMissing({ ...seen, done: true }, T0), true);
  assert.equal(finishedBeforeMissing({ ...seen, bytes: 100 }, T0), true);
  assert.equal(finishedBeforeMissing({ ...seen, speed: 1 }, T0 + 25_000), true); // 50 + 1×25 秒×2
  assert.equal(finishedBeforeMissing({ ...seen, speed: 1 }, T0 + 10_000), false);
  assert.equal(finishedBeforeMissing({ ...seen, speed: 100, running: false }, T0 + MIN), false);
  assert.equal(finishedBeforeMissing({ ...seen, total: 0, bytes: 100 }, T0), false);
});

// ---- 接続先 ----
test('checkJdUrl: 127.0.0.1・localhost の http だけ。空は見届けない', () => {
  assert.deepEqual(checkJdUrl(''), { ok: true, url: '' });
  assert.deepEqual(checkJdUrl(' 127.0.0.1:3128 '), { ok: true, url: 'http://127.0.0.1:3128' });
  assert.deepEqual(checkJdUrl('http://localhost:3128/'), { ok: true, url: 'http://localhost:3128' });
  for (const bad of [
    'https://127.0.0.1:3128',
    'http://192.168.0.2:3128',
    'http://127.0.0.1:3128/jd',
    'http://[x',
    'http://a:b@127.0.0.1',
  ]) {
    assert.equal(checkJdUrl(bad).ok, false, bad);
  }
});
