// ダウンロード済み（gofile-jd2 で JD2 へ送ったコンテンツ）の記録と、済みのタブを閉じる処理。
// storage.local の done に { contentId: 送った時刻 } で覚える。期限なし、DONE_MAX を超えたら古いものから消す。
import { browser } from 'wxt/browser';
import { contentIdFromUrl } from '@/utils/gofile';
import { capDone, isDone, mergeDone, parseDoneExport } from '@/utils/tab-cleaner';
import { tabUrl, withLog, type Tab, type TabId } from './core';
import { getDone } from './log';
import { closeTab } from './close';

// #file= 付き（フォルダの一部のファイルだけ送った）は覚えない。フォルダ全体を済みにすると、
// 残りのファイルを取りに戻れなくなるため。
export const markDone = (urls: string[], senderTabId: TabId | undefined) =>
  withLog(async () => {
    const ids = urls
      .filter((u) => !/#file=/i.test(u))
      .map(contentIdFromUrl)
      .filter((id): id is string => !!id);
    if (!ids.length) return;
    // 送ったタブ自身は閉じない（そのまま残りの操作を続けられるように）
    // （送ってすぐ閉じたタブは覚えない）
    if (senderTabId != null && (await browser.tabs.get(senderTabId).catch(() => null))) await allowDone(senderTabId);
    const done = await getDone();
    const now = Date.now();
    for (const id of ids) done[id] = now;
    await browser.storage.local.set({ done: capDone(done) });
  });

// 書き出したファイルから読み込んだ済みの記録を合わせる（設定の画面から）。
// 中身はここでも確かめる（ページを通さずに届いた形でも、壊れた記録を入れないように）
export const importDone = (data: unknown) =>
  withLog(async () => {
    const parsed = parseDoneExport(data);
    if (!parsed) return { error: '済みの記録の形ではありません' };
    const { done, added, updated } = mergeDone(await getDone(), parsed.done);
    if (added || updated) await browser.storage.local.set({ done });
    const total = Object.keys(done).length;
    return parsed.invalid ? { added, updated, total, invalid: parsed.invalid } : { added, updated, total };
  });

// 済みでも閉じないタブ（履歴から開き直したタブ・送ったタブ）。そのタブが開いている間だけ有効。
// service worker が止まっても残るよう storage.session にも置き、すぐ効くようメモリにも持つ
const allowedTabs = new Set<TabId>();
let allowedLoaded = false;
async function loadAllowed(): Promise<void> {
  if (allowedLoaded) return;
  const { allowDone = [] } = (await browser.storage.session.get('allowDone')) as { allowDone?: TabId[] };
  for (const id of allowDone) allowedTabs.add(id);
  allowedLoaded = true;
}
export async function allowDone(tabId: TabId): Promise<void> {
  await loadAllowed();
  allowedTabs.add(tabId);
  await browser.storage.session.set({ allowDone: [...allowedTabs] });
}
export async function forgetAllowed(tabId: TabId): Promise<void> {
  await loadAllowed();
  if (!allowedTabs.delete(tabId)) return;
  await browser.storage.session.set({ allowDone: [...allowedTabs] });
}

// 履歴をたどって開いたタブか（戻る・進む、「閉じたタブを開く」(Ctrl+Shift+T)、ブラウザ起動時の復元）。
// どれも利用者がわざと開き直したものなので、済みでも閉じない。
// - まだ読み込んでいない・休止中のタブ: 起動時に復元したまま開いていないタブか、前から開いていたタブ。閉じない
// - 読み込み中で行き先がまだ決まっていない: 新しく開いたものとして扱う
// - 読めない時（ページを読む権限がないなど）: 新しく開いたものとして扱う
async function openedFromHistory(tab: Tab): Promise<boolean> {
  if (tab.status === 'unloaded' || tab.discarded) return true;
  if (tab.pendingUrl) return false;
  const res = await browser.scripting
    .executeScript({
      target: { tabId: tab.id! },
      injectImmediately: true,
      func: () => {
        // Navigation API（Chrome 123 以降）は、戻るでキャッシュから出したページも数える
        const a = (globalThis as { navigation?: { activation?: { navigationType?: string } } }).navigation?.activation
          ?.navigationType;
        if (a) return a === 'traverse';
        return (
          (performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined)?.type === 'back_forward'
        );
      },
    })
    .catch(() => null);
  return res?.[0]?.result === true;
}

// 済みのコンテンツのタブを閉じる。ピン留め・残すタブ・履歴をたどって開いたタブは閉じない。
// onlyIds を渡すとその contentId だけ。
export async function closeDone(onlyIds: Set<string> | null = null): Promise<number> {
  const done = await getDone();
  await loadAllowed();
  let closed = 0;
  for (const t of await browser.tabs.query({})) {
    const id = contentIdFromUrl(tabUrl(t));
    if (!id || !isDone(done, id) || (onlyIds && !onlyIds.has(id))) continue;
    if (t.pinned || allowedTabs.has(t.id!)) continue;
    if (await openedFromHistory(t)) {
      await allowDone(t.id!); // このタブを開いている間は、もう聞かない
      continue;
    }
    if (await closeTab(t, 'done')) closed++;
  }
  return closed;
}
