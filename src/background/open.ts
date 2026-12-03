// タブをまとめて開く：履歴から開き直す・貼った一覧や右クリックで拾ったリンクを開く。
// どちらも同じ「開き直し」の列（reopenState）を使い、同時には 1 つしか動かさない。
import { browser } from 'wxt/browser';
import { contentIdFromUrl, parseGofileList } from '@/utils/gofile';
import { isDone, type DoneRecord, type LogEntry, type OpenListResult, type Progress } from '@/utils/tab-cleaner';
import { sleep, tabUrl, type Tab } from './core';
import { removeFromLog } from './log';
import { allowDone } from './done';

// まとめて開く時は REOPEN_GAP ずつ間隔をあけて、Too many requests を起こしにくくする。
export const REOPEN_GAP = 1_500;

// 開き直しの進み具合。ポップアップを開き直しても表示でき、二重実行の判定にも使う
let reopenState: Progress | null = null;
export const getReopenState = (): Progress | null => reopenState;

function reportReopen(): void {
  browser.runtime.sendMessage({ type: 'reopenProgress', reopen: reopenState }).catch(() => {});
}

// ---- 履歴から開き直す ----
// 同じ contentId のタブが既に開いていれば新しく開かずそこを使う。
// 別の開き直しが動いていれば { busy: true } を返す。終わったら {} を返す
export async function startReopen(entries: LogEntry[], focus: boolean): Promise<{ busy?: true }> {
  if (reopenState) return { busy: true };
  reopenState = { done: 0, total: entries.length };
  reportReopen();
  await reopen(entries, focus)
    .catch((e: unknown) => console.warn(e))
    .finally(() => { reopenState = null; reportReopen(); });
  return {};
}

async function reopen(entries: LogEntry[], focus: boolean): Promise<void> {
  const tabs = await browser.tabs.query({});
  const openIds = new Map<string, Tab>();
  for (const t of tabs) {
    const id = contentIdFromUrl(tabUrl(t));
    if (id && !openIds.has(id)) openIds.set(id, t);
  }
  const done = new Set<string>();
  let opened = 0;
  for (const e of entries) {
    const id = e.contentId || contentIdFromUrl(e.url);
    const key = id || e.url;
    const existing = id ? openIds.get(id) : undefined;
    if (existing) {
      await allowDone(existing.id!);
      if (focus) {
        await browser.tabs.update(existing.id!, { active: true }).catch(() => {});
        await browser.windows.update(existing.windowId, { focused: true }).catch(() => {});
      }
    } else if (!done.has(key)) {
      if (opened++ > 0) await sleep(REOPEN_GAP);
      const tab = await browser.tabs.create({ url: e.url, active: focus });
      await allowDone(tab.id!);
    }
    done.add(key);
    // 開き直した分は履歴から外す（途中で止まっても、開いた分だけ消える）
    await removeFromLog(e);
    if (reopenState) reopenState.done++;
    reportReopen();
  }
}

// ---- URL をまとめて開く（ポップアップに貼った一覧・右クリックで拾ったリンク）----
// 飛ばすもの: すでに開いている（一覧の中で同じ contentId が 2 回目以降のものも含む）・履歴で不存在・済み。
// 開くのは履歴の「すべて開く」と同じ列で、同じ間隔をあけて後ろで開く。開き始める前に件数を返す。
// bareIds: ID だけの行も受け付けるか（utils/gofile.ts の parseGofileList を参照）
export async function openList(text: string, { bareIds = true } = {}): Promise<OpenListResult> {
  if (reopenState) return { busy: true };
  const { urls, skipped: unreadable } = parseGofileList(text, { bareIds });
  const [stored, tabs] = await Promise.all([
    browser.storage.local.get(['log', 'done']) as Promise<{ log?: LogEntry[]; done?: DoneRecord }>,
    browser.tabs.query({}),
  ]);
  if (reopenState) return { busy: true }; // 待っている間に別の開き直しが始まった
  const { log = [], done = {} } = stored;
  const notFound = new Set(log.filter((e) => e.reason === 'notFound').map((e) => e.contentId || contentIdFromUrl(e.url)));
  const open = new Set(tabs.map((t) => contentIdFromUrl(tabUrl(t))).filter(Boolean));
  const skipped = { open: 0, notFound: 0, done: 0 };
  const toOpen: string[] = [];
  for (const url of urls) {
    const id = contentIdFromUrl(url)!; // parseGofileList が出す URL はどれも読める（テストで見張っている）
    if (open.has(id)) skipped.open++;
    else if (notFound.has(id)) skipped.notFound++;
    else if (isDone(done, id)) skipped.done++;
    else { toOpen.push(url); open.add(id); }
  }
  if (toOpen.length) {
    const state: Progress = { done: 0, total: toOpen.length };
    reopenState = state;
    reportReopen();
    (async () => {
      for (const [i, url] of toOpen.entries()) {
        if (i > 0) await sleep(REOPEN_GAP);
        await browser.tabs.create({ url, active: false }).catch((e: unknown) => console.warn(e));
        state.done++;
        reportReopen();
      }
    })().catch((e: unknown) => console.warn(e)).finally(() => { reopenState = null; reportReopen(); });
  }
  return { opened: toOpen.length, skipped, unreadable };
}
