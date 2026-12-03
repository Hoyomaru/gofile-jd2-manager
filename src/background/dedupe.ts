// 重複タブの整理。同じコンテンツ（contentId）のタブが 2 つ以上あれば、1 つを残して閉じる。
import { browser } from 'wxt/browser';
import { contentIdFromUrl } from '@/utils/gofile';
import { tabUrl, type Tab } from './core';
import { closeTab } from './close';

// Gofile タブを contentId ごとにまとめる。onlyIds を渡すとその contentId だけ。
export function groupByContent(tabs: Tab[], onlyIds: Set<string> | null = null): Map<string, Tab[]> {
  const groups = new Map<string, Tab[]>();
  for (const t of tabs) {
    const id = contentIdFromUrl(tabUrl(t));
    if (!id || (onlyIds && !onlyIds.has(id))) continue;
    const list = groups.get(id);
    if (list) list.push(t);
    else groups.set(id, [t]);
  }
  return groups;
}

// 同じ contentId のタブのうち「最初に開いたタブ」(= tab.id が最小) を残す。
// ピン留めタブは閉じない。ピン留めが含まれる場合はそれを優先して残す。
// 実際の整理（dedupe）とポップアップの件数（getStatus）は、この決まりを共通で使う。
export function splitDuplicates(list: Tab[]): { keep: Tab; dups: Tab[] } {
  const sorted = [...list].sort((a, b) => (Number(b.pinned) - Number(a.pinned)) || (a.id! - b.id!));
  return { keep: sorted[0]!, dups: sorted.slice(1).filter((t) => !t.pinned) };
}

export async function dedupe(onlyIds: Set<string> | null = null): Promise<number> {
  const groups = groupByContent(await browser.tabs.query({}), onlyIds);
  let closed = 0;
  for (const list of groups.values()) {
    const { keep, dups } = splitDuplicates(list);
    if (!dups.length) continue;
    const activeDup = dups.find((t) => t.active);
    if (activeDup) await switchToKept(keep, activeDup);
    for (const t of dups) if (await closeTab(t, 'duplicate')) closed++;
  }
  return closed;
}

// 選ばれていた重複タブを閉じる前に、残すタブへ切り替える。
// tab.active は「そのウィンドウで選ばれている」だけなので、別のウィンドウへ移るのは
// いま見ているウィンドウ（最後にフォーカスしたウィンドウ）のタブだった時だけにする。
async function switchToKept(keep: Tab, activeDup: Tab): Promise<void> {
  if (keep.windowId === activeDup.windowId) {
    await browser.tabs.update(keep.id!, { active: true }).catch(() => {});
    return;
  }
  const focused = await browser.windows.getLastFocused().catch(() => null);
  if (focused?.id !== activeDup.windowId) return; // 後ろのウィンドウ：閉じるだけ（Chrome が隣のタブを選ぶ）
  await browser.tabs.update(keep.id!, { active: true }).catch(() => {});
  await browser.windows.update(keep.windowId, { focused: true }).catch(() => {});
}
