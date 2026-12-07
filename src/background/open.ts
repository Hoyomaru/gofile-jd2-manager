// タブをまとめて開く：履歴から開き直す・貼った一覧や右クリックで拾ったリンクを開く。
// まとめて開く分はどれも待ち行列（queue.ts）に入れ、そこで間隔をあけて開く。
// 履歴の ↻（1 件・そのタブへ移る）だけは、待ち行列を通さずにすぐ開く。
import { browser } from 'wxt/browser';
import { contentIdFromUrl, parseGofileList } from '@/utils/gofile';
import { isDone, type DoneRecord, type LogEntry, type OpenListResult } from '@/utils/tab-cleaner';
import { tabUrl, type Tab } from './core';
import { removeFromLog } from './log';
import { allowDone } from './done';
import { addToQueue, pumpQueue } from './queue';

// ---- 履歴から開き直す ----
// focus: true（↻）はすぐ開いてそのタブへ移る。同じ contentId のタブが既に開いていればそこへ移る。
// focus: false（すべて開く）は待ち行列に入れる。どちらも済みでも閉じない扱いにし、開いたら履歴から外す
export async function startReopen(entries: LogEntry[], focus: boolean): Promise<Record<string, never>> {
  if (!focus) {
    await addToQueue(entries.map((e) => ({ url: e.url, reopen: { at: e.at, url: e.url } })));
    void pumpQueue();
    return {};
  }
  await reopenNow(entries).catch((e: unknown) => console.warn(e));
  return {};
}

async function reopenNow(entries: LogEntry[]): Promise<void> {
  const tabs = await browser.tabs.query({});
  const openIds = new Map<string, Tab>();
  for (const t of tabs) {
    const id = contentIdFromUrl(tabUrl(t));
    if (id && !openIds.has(id)) openIds.set(id, t);
  }
  for (const e of entries) {
    const id = e.contentId || contentIdFromUrl(e.url);
    const existing = id ? openIds.get(id) : undefined;
    if (existing) {
      await allowDone(existing.id!);
      await browser.tabs.update(existing.id!, { active: true }).catch(() => {});
      await browser.windows.update(existing.windowId, { focused: true }).catch(() => {});
    } else {
      const tab = await browser.tabs.create({ url: e.url, active: true });
      await allowDone(tab.id!);
      if (id) openIds.set(id, tab);
    }
    await removeFromLog(e);
  }
}

// ---- URL をまとめて開く（ポップアップに貼った一覧・右クリックで拾ったリンク）----
// 飛ばすもの: すでに開いている（一覧の中で同じ contentId が 2 回目以降のものも含む）・履歴で不存在・済み・
// 待ち行列にある・待ち行列の上限を超えた。残りを待ち行列に入れ、入れた数を返す（開くのは待ち行列）。
// bareIds: ID だけの行も受け付けるか（utils/gofile.ts の parseGofileList を参照）
export async function openList(text: string, { bareIds = true } = {}): Promise<OpenListResult> {
  const { urls, skipped: unreadable } = parseGofileList(text, { bareIds });
  const [stored, tabs] = await Promise.all([
    browser.storage.local.get(['log', 'done']) as Promise<{ log?: LogEntry[]; done?: DoneRecord }>,
    browser.tabs.query({}),
  ]);
  const { log = [], done = {} } = stored;
  const notFound = new Set(log.filter((e) => e.reason === 'notFound').map((e) => e.contentId || contentIdFromUrl(e.url)));
  const open = new Set(tabs.map((t) => contentIdFromUrl(tabUrl(t))).filter(Boolean));
  const skipped = { open: 0, queued: 0, notFound: 0, done: 0, full: 0 };
  const toQueue: string[] = [];
  for (const url of urls) {
    const id = contentIdFromUrl(url)!; // parseGofileList が出す URL はどれも読める（テストで見張っている）
    if (open.has(id)) skipped.open++;
    else if (notFound.has(id)) skipped.notFound++;
    else if (isDone(done, id)) skipped.done++;
    else {
      toQueue.push(url);
      open.add(id);
    }
  }
  const r = toQueue.length ? await addToQueue(toQueue.map((url) => ({ url }))) : { added: 0, queued: 0, full: 0 };
  skipped.queued = r.queued;
  skipped.full = r.full;
  void pumpQueue();
  return { queued: r.added, skipped, unreadable };
}
