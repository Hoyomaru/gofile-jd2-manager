// 今開いている Gofile タブの状況（ポップアップの表示）と、アイコンのバッジ。
import { browser } from 'wxt/browser';
import { contentIdFromUrl } from '@/utils/gofile';
import type { Status } from '@/utils/tab-cleaner';
import { tabUrl, type Tab } from './core';
import { getDone } from './log';
import { groupByContent, splitDuplicates } from './dedupe';
import { getRetryMap } from './retry';
import { getPasswordMap } from './password';
import { getReopenState } from './open';
import { getScanState } from './scan';

export async function getStatus(): Promise<Status> {
  return { ...await getTabStatus(), doneCount: Object.keys(await getDone()).length };
}

// タブの状況だけ。バッジはタブが変わるたびに数えるので、済みの記録（最大 2 万件）は読まない
async function getTabStatus(): Promise<Omit<Status, 'doneCount'>> {
  const tabs = (await browser.tabs.query({})).filter((t) => contentIdFromUrl(tabUrl(t)));
  // 閉じられる重複タブの数（ピン留めは閉じないので数えない）
  let duplicates = 0;
  for (const list of groupByContent(tabs).values()) duplicates += splitDuplicates(list).dups.length;
  const sleeping = (t: Tab) => t.discarded || t.status === 'unloaded';
  // 再試行の記録は、今も開いている Gofile タブの分だけ数える
  const retry = await getRetryMap();
  const inRetry = tabs.filter((t) => retry[t.id!]);
  // パスワード待ちも、今も同じコンテンツを開いているタブの分だけ数える
  const password = await getPasswordMap();
  const passwordTabs = tabs.filter((t) => password[t.id!] && password[t.id!] === contentIdFromUrl(tabUrl(t))).map((t) => t.id!);
  return {
    total: tabs.length,
    duplicates,
    sleeping: tabs.filter(sleeping).length,
    // 休止したタブは待機の時計も止まっているので、再試行待ちには数えない
    retrying: inRetry.filter((t) => !retry[t.id!]!.gaveUp && !sleeping(t)).length,
    gaveUp: inRetry.filter((t) => retry[t.id!]!.gaveUp).length,
    password: passwordTabs.length,
    passwordTabs,
    scan: getScanState(),
    reopen: getReopenState(),
  };
}

// ---- アイコンのバッジ ----
// 手を付けたほうがいいタブの数（閉じられる重複・再試行を中止・パスワード待ち）。0 なら出さない。
// アイコンのツールチップには、その内訳を出す（数だけでは何の数かわからないので）。
// タブの変化は一度にたくさん届くので、BADGE_DELAY の間はまとめて 1 回だけ数える
const BADGE_DELAY = 200;
const BADGE_COLOR = '#8f5400'; // ポップアップの注意の色（--warn）
const APP_NAME = 'Gofile Tab Cleaner';
let badgeTimer: ReturnType<typeof setTimeout> | undefined;

export function initBadge(): void {
  browser.action.setBadgeBackgroundColor({ color: BADGE_COLOR }).catch(() => {});
  updateBadgeSoon();
}

export function updateBadgeSoon(): void {
  clearTimeout(badgeTimer);
  badgeTimer = setTimeout(async () => {
    const st = await getTabStatus().catch(() => null);
    if (!st) return;
    const parts = [
      st.duplicates && `重複 ${st.duplicates}`,
      st.gaveUp && `再試行を中止 ${st.gaveUp}`,
      st.password && `パスワード待ち ${st.password}`,
    ].filter(Boolean);
    const n = st.duplicates + st.gaveUp + st.password;
    await browser.action.setBadgeText({ text: n ? String(n) : '' }).catch(() => {});
    await browser.action.setTitle({ title: parts.length ? `${APP_NAME}\n手を付けたほうがいいタブ：${parts.join('・')}` : APP_NAME })
      .catch(() => {});
  }, BADGE_DELAY);
}
