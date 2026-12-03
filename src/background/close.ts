// タブを閉じて履歴に残す。不存在の報告を受けて閉じるのもここ。
import { browser } from 'wxt/browser';
import { contentIdFromUrl } from '@/utils/gofile';
import type { CloseReason } from '@/utils/tab-cleaner';
import { getSettings, tabUrl, type Tab, type TabId } from './core';
import { addLog } from './log';

// 手動整理の間にこの拡張機能が閉じたタブと、その理由。
// 整理中のタブを自動処理（content script からの不存在報告や自動の重複整理）が先に閉じた時に、
// checkTab が「確認できなかった」ではなく本当の理由で数えるために使う。
const closedDuringScan = new Map<TabId, CloseReason>();
let tracking = false;

// 手動整理の始めと終わりに呼ぶ（どちらも、それまでの記録を消す）
export function trackClosures(on: boolean): void {
  tracking = on;
  closedDuringScan.clear();
}
export const closedReason = (tabId: TabId): CloseReason | undefined => closedDuringScan.get(tabId);

export async function closeTab(tab: Tab, reason: CloseReason): Promise<boolean> {
  const tabId = tab.id!;
  // remove の完了を待つ間に checkTab がタブの消失に気づくことがあるので、先に記録する
  const mark = tracking && !closedDuringScan.has(tabId);
  if (mark) closedDuringScan.set(tabId, reason);
  try {
    await browser.tabs.remove(tabId);
    const url = tabUrl(tab);
    await addLog({ url, contentId: contentIdFromUrl(url), title: tab.title || '', reason, at: Date.now() });
    return true;
  } catch {
    if (mark) closedDuringScan.delete(tabId);
    return false; // 既に閉じられていた等
  }
}

// ---- 不存在タブ（content script からの報告）----
export async function handleNotFound(tabId: TabId, contentId: unknown): Promise<void> {
  const { autoNotFound } = await getSettings();
  if (!autoNotFound) return;
  const tab = await browser.tabs.get(tabId).catch(() => null);
  // 報告後に別ページへ移動していたら閉じない
  if (!tab || tab.pinned || contentIdFromUrl(tab.url) !== contentId) return;
  await closeTab(tab, 'notFound');
}
