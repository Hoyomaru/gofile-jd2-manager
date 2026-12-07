// ---- Too many requests の再試行（content script からの問い合わせ）----
// 待ち時間は 10秒 → 20秒 → 40秒… と倍にしていく（±20% ばらつかせる）。
// さらに全タブで再読み込みの時刻を RETRY_GAP ずつずらし、一斉に再アクセスしないようにする。
// 実際の待機と再読み込みはタブ側（content script）で行う（service worker は止まることがあるため）。
import { browser } from 'wxt/browser';
import { RETRY_MAX, type TooManyReply } from '@/utils/tab-cleaner';
import { enqueue, getSettings, sleep, type TabId } from './core';
import { REOPEN_GAP } from './queue';

const RETRY_BASE = 10_000;
const RETRY_GAP = 2_000;
const RETRY_RESET = 10 * 60_000; // 最後の再試行からこれだけ経ったら回数を数え直す

// storage.session の retry = { tabId: 記録 }
interface RetryRecord {
  attempt: number;
  at: number;
  gaveUp?: boolean;
}
type RetryMap = Record<string, RetryRecord>;

export const getRetryMap = async (): Promise<RetryMap> =>
  ((await browser.storage.session.get('retry')) as { retry?: RetryMap }).retry ?? {};

export async function handleTooMany(tabId: TabId): Promise<TooManyReply> {
  const { autoRetry } = await getSettings();
  if (!autoRetry) return { off: true };
  const { retry = {}, nextSlot = 0 } = (await browser.storage.session.get(['retry', 'nextSlot'])) as {
    retry?: RetryMap;
    nextSlot?: number;
  };
  const now = Date.now();
  const prev = retry[tabId];
  const attempt = prev && now - prev.at < RETRY_RESET ? prev.attempt + 1 : 1;
  if (prev && attempt > RETRY_MAX) {
    // あきらめる（タブは閉じない）。ポップアップで数えてまとめて再試行できるよう、印を付けておく。
    // 回数と時刻は変えないので、RETRY_RESET が過ぎるまでは手で再読み込みしても中止のまま
    retry[tabId] = { ...prev, gaveUp: true };
    await browser.storage.session.set({ retry });
    return { delay: null, max: RETRY_MAX };
  }
  const backoff = RETRY_BASE * 2 ** (attempt - 1) * (0.8 + Math.random() * 0.4);
  const at = Math.max(now + backoff, nextSlot);
  retry[tabId] = { attempt, at };
  await browser.storage.session.set({ retry, nextSlot: at + RETRY_GAP });
  return { delay: Math.round(at - now), attempt, max: RETRY_MAX };
}

export async function forgetRetry(tabId: TabId): Promise<void> {
  const retry = await getRetryMap();
  if (!Object.hasOwn(retry, tabId)) return;
  delete retry[tabId];
  await browser.storage.session.set({ retry });
}

// ---- 再試行を中止したタブをもう一度試す（ポップアップのボタン）----
// 中止の印を消して回数を数え直し、REOPEN_GAP ずつ間隔をあけて再読み込みする。
// 読み込んだ後は、また Too many requests なら content script が 1 回目から再試行を問い合わせる。
// 前の分がまだ終わっていなければ { busy: true } を返す。終わったら {} を返す
let retryingGaveUp = false;

export async function retryGaveUp(): Promise<{ busy?: true }> {
  if (retryingGaveUp) return { busy: true };
  retryingGaveUp = true;
  try {
    const tabIds =
      (await enqueue(async () => {
        const retry = await getRetryMap();
        const ids = Object.keys(retry)
          .filter((k) => retry[k]!.gaveUp)
          .map(Number);
        for (const id of ids) delete retry[id];
        await browser.storage.session.set({ retry });
        return ids;
      })) ?? []; // enqueue は失敗時に undefined を返す
    let reloaded = 0;
    for (const id of tabIds) {
      if (reloaded++ > 0) await sleep(REOPEN_GAP);
      await browser.tabs.reload(id).catch(() => {});
    }
  } catch (e) {
    console.warn(e);
  } finally {
    retryingGaveUp = false;
  }
  return {};
}
