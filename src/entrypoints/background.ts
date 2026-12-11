// service worker の入り口。処理は src/background/ に役割ごとに分けてあり、ここではイベントの登録だけをする。
//   core       設定・タブの URL・処理の列（enqueue・withLog）
//   log        履歴と済みの記録の読み書き
//   close      タブを閉じて履歴に残す・不存在の報告
//   dedupe     重複タブの整理
//   done       ダウンロード済みの記録（JD2 で落とし終えるのを見届ける）と、済みのタブを閉じる
//   jd2        JD2 のローカル API を呼ぶ（origin-rule：JD2 へのリクエストの Origin を外す決まり）
//   auto-clean 自動の整理（重複・済み）をまとめて動かす
//   retry      Too many requests の再試行
//   password   パスワード待ちの記録
//   open       履歴から開き直す・一覧のリンクをまとめて開く（待ち行列に入れる）
//   queue      待ち行列（storage に残し、上限と間隔を守って開く）
//   menu       右クリックメニュー
//   scan       手動の一括整理
//   status     ポップアップの状況とアイコンのバッジ
//   send       JD2 へ送る（Click'n'Load）・未送信の送り直し・送信履歴（cnl：Click'n'Load を呼ぶ）
//   messages   メッセージの受け口
import { browser } from 'wxt/browser';
import { defineBackground } from 'wxt/utils/define-background';
import { contentIdFromUrl } from '@/utils/gofile';
import { enqueue } from '@/background/core';
import { PRUNE_ALARM, pruneLog } from '@/background/log';
import { forgetAllowed, JD_WATCH_ALARM, resumeWatch, watchPending } from '@/background/done';
import { autoCleanSoon } from '@/background/auto-clean';
import { forgetRetry } from '@/background/retry';
import { setPassword } from '@/background/password';
import { createMenu, handleMenuClick } from '@/background/menu';
import { QUEUE_ALARM, pumpQueue } from '@/background/queue';
import { initBadge, updateBadgeSoon } from '@/background/status';
import { onMessage } from '@/background/messages';
import { autoResendTick, CNL_RESEND_ALARM, scheduleResend } from '@/background/send';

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
  browser.contextMenus.onClicked.addListener((info, tab) => {
    handleMenuClick(info, tab).catch((e: unknown) => console.warn(e));
  });

  const ensureAlarm = () => browser.alarms.create(PRUNE_ALARM, { periodInMinutes: 60 });
  browser.runtime.onInstalled.addListener(() => {
    ensureAlarm();
    enqueue(pruneLog);
    createMenu();
    void resumeWatch();
    void scheduleResend(true);
  });
  browser.runtime.onStartup.addListener(() => {
    ensureAlarm();
    enqueue(pruneLog);
    void resumeWatch();
    void scheduleResend(true);
  });
  browser.alarms.onAlarm.addListener((a) => {
    if (a.name === PRUNE_ALARM) enqueue(pruneLog);
    if (a.name === QUEUE_ALARM) void pumpQueue();
    // JD2 待ち：JD2 で落とし終えたものを済みにする
    if (a.name === JD_WATCH_ALARM) watchPending().catch((e: unknown) => console.warn(e));
    // 未送信の自動の送り直し：JD2 が起動していれば送り直す
    if (a.name === CNL_RESEND_ALARM) autoResendTick().catch((e: unknown) => console.warn(e));
  });
  browser.storage.onChanged.addListener((changes, area) => {
    if (area === 'sync' && changes.retentionDays) enqueue(pruneLog);
    if (area === 'sync' && changes.openLimit) void pumpQueue();
    // 自動の送り直しをオンにした・接続先を変えた時は、少しあとに 1 回確かめる
    if (area === 'sync' && (changes.cnlAutoResend || changes.cnlUrl)) scheduleResend(true).catch(() => {});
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

  // 待ち行列：タブが閉じた・別のページへ移った（Gofile のタブが減ったかもしれない）時に続きを開く。
  // service worker が起きた時にも、止まる前の続きを開く（ブラウザを起動し直した後の分は一時停止にする）
  browser.tabs.onRemoved.addListener(() => {
    void pumpQueue();
  });
  browser.tabs.onUpdated.addListener((_tabId, changeInfo) => {
    if (changeInfo.url) void pumpQueue();
  });
  void pumpQueue();

  browser.tabs.onRemoved.addListener((tabId) => {
    enqueue(() => forgetRetry(tabId));
    enqueue(() => setPassword(tabId, null));
    enqueue(() => forgetAllowed(tabId));
  });
}
