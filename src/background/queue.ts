// 待ち行列：まとめて開く URL（ポップアップに貼った一覧・右クリックで拾ったリンク・履歴の「すべて開く」）を
// storage.local の openQueue に残し、先頭から REOPEN_GAP ずつ間隔をあけて開く。
// - 開いている Gofile のタブ（/d/ のタブ、全ウィンドウ）が上限（設定 openLimit）に達している間は開かずに待ち、
//   タブが閉じた・別のページへ移った・上限を変えた時に続きを開く
// - service worker が止まっても storage に残るので、次に起きた時（タブの変化・1 分ごとの alarm）に続きから開く
// - ブラウザを起動し直した時（と拡張機能を入れ直した時）に残っていた分は、開かずに一時停止にする。
//   起動直後に勝手にタブが開くと驚くため。storage.session の queueLive（ブラウザを閉じると消える）で見分ける
// openQueue の読み書きはこのモジュールだけが行い、1 本の列（withQueue）に並べる。
import { browser } from 'wxt/browser';
import { contentIdFromUrl } from '@/utils/gofile';
import {
  QUEUE_MAX,
  isDone,
  type DoneRecord,
  type LogEntry,
  type OpenQueue,
  type QueueItem,
  type QueueStatus,
} from '@/utils/tab-cleaner';
import { getSettings, sleep, tabUrl, type Tab, type TabId } from './core';
import { removeFromLog } from './log';
import { allowDone } from './done';

// まとめて開く時の間隔（Too many requests を起こしにくくする）。再試行を中止したタブの再読み込みでも使う
export const REOPEN_GAP = 1_500;
// 予備の起こし役。開いている途中で service worker が止まっても、1 分以内に続きを開く
export const QUEUE_ALARM = 'openQueue';
const LIVE_KEY = 'queueLive';

const warn = (e: unknown) => console.warn(e);

let chain: Promise<unknown> = Promise.resolve();
const withQueue = <T>(fn: () => Promise<T>): Promise<T> => {
  const next = chain.then(fn, fn);
  chain = next.catch(warn);
  return next;
};

const getQueue = async (): Promise<OpenQueue> =>
  ((await browser.storage.local.get('openQueue')) as { openQueue?: OpenQueue }).openQueue ?? { items: [], paused: false };

const isLive = async (): Promise<boolean> =>
  !!((await browser.storage.session.get(LIVE_KEY)) as { queueLive?: boolean })[LIVE_KEY];

// 空ならキーごと消す。動いている間だけ予備の alarm を置く
async function saveQueue(q: OpenQueue): Promise<void> {
  if (!q.items.length) await browser.storage.local.remove('openQueue');
  else await browser.storage.local.set({ openQueue: q });
  if (q.items.length && !q.paused) await browser.alarms.create(QUEUE_ALARM, { periodInMinutes: 1 });
  else await browser.alarms.clear(QUEUE_ALARM);
}

// このブラウザの起動で初めて待ち行列にさわる時、前の起動から残っていた分を一時停止にする（withQueue の中で呼ぶ）
async function settled(q: OpenQueue): Promise<OpenQueue> {
  if (await isLive()) return q;
  if (q.items.length && !q.paused) {
    q = { ...q, paused: true };
    await saveQueue(q);
  }
  await browser.storage.session.set({ [LIVE_KEY]: true });
  return q;
}

// ---- 足す・止める・再開・中止 ----
// 待ち行列にすでにある contentId は足さない（queued に数える）。QUEUE_MAX を超えた分も足さない（full に数える）。
// 一時停止中に足した時は止めたままにする（ポップアップに「一時停止中」と出る）
export const addToQueue = (items: QueueItem[]) =>
  withQueue(async () => {
    const q = await settled(await getQueue());
    const have = new Set(q.items.map((i) => contentIdFromUrl(i.url)));
    let added = 0;
    let queued = 0;
    let full = 0;
    for (const item of items) {
      const id = contentIdFromUrl(item.url);
      if (id && have.has(id)) queued++;
      else if (q.items.length >= QUEUE_MAX) full++;
      else {
        q.items.push(item);
        have.add(id);
        added++;
      }
    }
    if (added) await saveQueue(q);
    return { added, queued, full };
  });

export const pauseQueue = () =>
  withQueue(async () => {
    const q = await getQueue();
    if (!q.items.length || q.paused) return;
    await saveQueue({ ...q, paused: true });
  });

export const resumeQueue = async (): Promise<void> => {
  await withQueue(async () => {
    await browser.storage.session.set({ [LIVE_KEY]: true });
    const q = await getQueue();
    if (q.items.length && q.paused) await saveQueue({ ...q, paused: false });
  });
  void pumpQueue();
};

export const clearQueue = () => withQueue(() => saveQueue({ items: [], paused: false }));

// ---- 上限に数えるタブ ----
// 開いている Gofile の /d/ タブに加えて、待ち行列が開いてから RECENT_MS 以内のタブも数える。
// 開いたばかりのタブは、読み込みの途中に URL が一瞬 Gofile に見えないことがあり（実際の Chromium で起きた）、
// その間に数えると上限を超えて開いてしまうため
const RECENT_MS = 30_000;
const recentlyOpened = new Map<TabId, number>();
export function countForLimit(allTabs: Tab[]): number {
  const now = Date.now();
  for (const [id, at] of recentlyOpened) if (now - at > RECENT_MS) recentlyOpened.delete(id);
  return allTabs.filter((t) => contentIdFromUrl(tabUrl(t)) || recentlyOpened.has(t.id!)).length;
}

// ---- 状況（ポップアップの表示）----
// allTabs: 今開いている全部のタブ（getStatus が取ったもの）
export async function getQueueStatus(allTabs: Tab[]): Promise<QueueStatus> {
  const gofileTabs = countForLimit(allTabs);
  const [q, { openLimit }, live] = await Promise.all([getQueue(), getSettings(), isLive()]);
  const remaining = q.items.length;
  // 前の起動から残っていて、まださわっていない分も一時停止として出す（次にさわった時に一時停止になる）
  const paused = remaining > 0 && (q.paused || !live);
  const limit = Number(openLimit) || 0;
  return { remaining, paused, waiting: remaining > 0 && !paused && limit > 0 && gofileTabs >= limit, limit };
}

// ---- 開く ----
// 1 本だけ動かす。動いている間に頼まれたら、終わった後にもう一度見直す（上限で止まった直後にタブが閉じた時など）
let running: Promise<void> | null = null;
let again = false;
let lastOpenedAt = 0;

export function pumpQueue(): Promise<void> {
  if (running) {
    again = true;
    return running;
  }
  running = (async () => {
    do {
      again = false;
      await drain().catch(warn);
    } while (again);
  })().finally(() => {
    running = null;
  });
  return running;
}

type Step = 'stop' | 'skipped' | 'opened';

async function drain(): Promise<void> {
  for (;;) {
    const wait = lastOpenedAt + REOPEN_GAP - Date.now();
    if (wait > 0) await sleep(wait); // 待つ間は列を空けておく（一時停止・中止・追加を受け付ける）
    const step = await withQueue(openNext);
    if (step === 'stop') return;
    if (step === 'opened') lastOpenedAt = Date.now();
  }
}

// 先頭の 1 件を開く（または飛ばす）。開き終わってから待ち行列から外す（途中で止まっても失わないように）
async function openNext(): Promise<Step> {
  const q = await settled(await getQueue());
  const item = q.items[0];
  if (!item || q.paused) return 'stop';
  const allTabs = await browser.tabs.query({});
  const tabs = allTabs.filter((t) => contentIdFromUrl(tabUrl(t)));
  const id = contentIdFromUrl(item.url);
  const existing = id ? tabs.find((t) => contentIdFromUrl(tabUrl(t)) === id) : undefined;

  let step: Step;
  if (existing || (!item.reopen && (await knownGone(id)))) {
    // もう開いている・済み・不存在（待っている間に変わったものも）。履歴から入れた分は、開いているタブを残す扱いにする
    if (existing && item.reopen) await allowDone(existing.id!);
    step = 'skipped';
  } else {
    const { openLimit } = await getSettings();
    if (openLimit > 0 && countForLimit(allTabs) >= openLimit) return 'stop';
    const tab = await browser.tabs.create({ url: item.url, active: false }).catch((e: unknown) => {
      warn(e);
      return null;
    });
    if (tab?.id != null) recentlyOpened.set(tab.id, Date.now());
    if (tab && item.reopen) await allowDone(tab.id!);
    step = 'opened';
  }
  if (item.reopen) await removeFromLog(item.reopen);
  q.items.shift();
  await saveQueue(q);
  return step;
}

// 済み、または履歴で不存在とわかっている contentId か（一覧から入れた分だけ確かめる）
async function knownGone(id: string | null): Promise<boolean> {
  if (!id) return false;
  const { log = [], done = {} } = (await browser.storage.local.get(['log', 'done'])) as { log?: LogEntry[]; done?: DoneRecord };
  return isDone(done, id) || log.some((e) => e.reason === 'notFound' && (e.contentId || contentIdFromUrl(e.url)) === id);
}
