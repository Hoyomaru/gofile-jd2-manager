// service worker の入り口。処理は src/background/ に役割ごとに分けてあり、ここではイベントの登録だけをする。
//   core       設定・タブの URL・処理の列（enqueue・withLog）
//   log        履歴と済みの記録の読み書き
//   close      タブを閉じて履歴に残す・不存在の報告
//   dedupe     重複タブの整理
//   done       ダウンロード済みの記録と、済みのタブを閉じる
//   auto-clean 自動の整理（重複・済み）をまとめて動かす
//   retry      Too many requests の再試行
//   password   パスワード待ちの記録
//   open       履歴から開き直す・一覧のリンクをまとめて開く
//   menu       右クリックメニュー
//   scan       手動の一括整理
//   status     ポップアップの状況とアイコンのバッジ
//   messages   メッセージの受け口
import { browser } from 'wxt/browser';
import { defineBackground } from 'wxt/utils/define-background';
import { contentIdFromUrl } from '@/utils/gofile';
import { enqueue } from '@/background/core';
import { PRUNE_ALARM, pruneLog } from '@/background/log';
import { forgetAllowed } from '@/background/done';
import { autoCleanSoon } from '@/background/auto-clean';
import { forgetRetry } from '@/background/retry';
import { setPassword } from '@/background/password';
import { createMenu, handleMenuClick } from '@/background/menu';
import { initBadge, updateBadgeSoon } from '@/background/status';
import { onMessage } from '@/background/messages';

// ビルドの時に WXT がこのファイルを読み込む（main の外のコードはビルド中にも動く）ので、
// chrome API を呼ぶ処理とリスナーの登録はすべて main() の中で行う。src/background/ のモジュールも、
// 読み込んだだけでは何もしない（関数が呼ばれた時に動く）。
export default defineBackground({
  type: 'module',
  main,
});

// ---- イベントの登録（service worker が起きるたびに、同期で全部登録する）----
function main(): void {
  globalThis.handleMenuClick = handleMenuClick;

  browser.runtime.onMessage.addListener(onMessage);
  browser.contextMenus.onClicked.addListener((info, tab) => { handleMenuClick(info, tab).catch((e: unknown) => console.warn(e)); });

  const ensureAlarm = () => browser.alarms.create(PRUNE_ALARM, { periodInMinutes: 60 });
  browser.runtime.onInstalled.addListener(() => {
    ensureAlarm();
    enqueue(pruneLog);
    createMenu();
  });
  browser.runtime.onStartup.addListener(() => { ensureAlarm(); enqueue(pruneLog); });
  browser.alarms.onAlarm.addListener((a) => { if (a.name === PRUNE_ALARM) enqueue(pruneLog); });
  browser.storage.onChanged.addListener((changes, area) => {
    if (area === 'sync' && changes.retentionDays) enqueue(pruneLog);
  });

  browser.tabs.onCreated.addListener(updateBadgeSoon);
  browser.tabs.onRemoved.addListener(updateBadgeSoon);
  browser.tabs.onUpdated.addListener((_tabId, changeInfo) => {
    // パスワード待ちの記録は、ここ（status: 'loading'）では消さない。消すのは content script の loaded・tooMany を受けた時
    if (changeInfo.url || changeInfo.pinned !== undefined || changeInfo.status) updateBadgeSoon();
  });
  browser.storage.onChanged.addListener((changes, area) => {
    if (area === 'session' && (changes.retry || changes.password)) updateBadgeSoon();
  });
  initBadge();

  // URL が Gofile のコンテンツに変わったら、自動の整理（重複・済み）にかける
  browser.tabs.onUpdated.addListener((_tabId, changeInfo) => {
    const id = changeInfo.url && contentIdFromUrl(changeInfo.url);
    if (id) autoCleanSoon(id);
  });

  browser.tabs.onRemoved.addListener((tabId) => {
    enqueue(() => forgetRetry(tabId));
    enqueue(() => setPassword(tabId, null));
    enqueue(() => forgetAllowed(tabId));
  });
}
