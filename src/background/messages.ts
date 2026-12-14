// ---- メッセージ ----
// content script・ポップアップ・設定の画面から届く形。type ごとに中身を確かめてから、各モジュールへ渡す
import { browser, type Browser } from 'wxt/browser';
import type { LogEntry } from '@/utils/settings';
import { enqueue, errorText } from './core';
import { clearRecords } from './log';
import { handleNotFound } from './close';
import { checkJd, importDone } from './done';
import { checkCnl, clearHistory, clearUnsent, dropUnsent, rememberPassword, resendUnsent, sendFromPage } from './send';
import { forgetRetry, handleTooMany, retryGaveUp } from './retry';
import { setPassword } from './password';
import { openList, startReopen } from './open';
import { clearQueue, pauseQueue, resumeQueue } from './queue';
import { startScan } from './scan';
import { getStatus } from './status';

type Message = { type?: unknown; [key: string]: unknown };
type Sender = Browser.runtime.MessageSender;
type Respond = (response?: unknown) => void;

// 失敗したら { error } で応える
const reply = (p: Promise<unknown>, sendResponse: Respond) =>
  p.then(sendResponse, (e: unknown) => sendResponse({ error: errorText(e) }));

// 拡張機能の中のページ（ポップアップ・設定の画面）から
const fromExtension = (sender: Sender) => !!sender.url?.startsWith(browser.runtime.getURL('/'));
// Gofile のページの content script（ブリッジ）から
const fromGofilePage = (sender: Sender) =>
  sender.tab?.id != null && /^https:\/\/(www\.)?gofile\.io\//.test(sender.url ?? sender.tab.url ?? '');

// ポップアップ・設定の画面からだけ受け付ける頼み。ほかから届いたら何もしない（応えない）。
// cnlCheck はページの中の画面からも届く（PAGE_REQUESTS）ので、ここには入れず、下でそれぞれ確かめる
const EXTENSION_ONLY = new Set([
  'scanAll',
  'status',
  'reopen',
  'openList',
  'retryGaveUp',
  'focusTab',
  'queuePause',
  'queueResume',
  'queueClear',
  'clearLog',
  'clearDone',
  'checkJd',
  'importDone',
]);

// ページの中の画面からの頼み（src/utils/cnl.ts の PAGE_REQUESTS）。知らない種類なら null
function onPageRequest(msg: Message, sender: Sender): Promise<unknown> | null {
  const tab = { id: sender.tab?.id, url: sender.url ?? sender.tab?.url };
  switch (msg.type) {
    case 'cnlSend':
      return sendFromPage(msg, tab);
    case 'cnlCheck':
      return checkCnl();
    case 'cnlResend':
      return resendUnsent();
    case 'cnlDropUnsent':
      return dropUnsent(msg.id).then((count) => ({ count }));
    case 'cnlClearUnsent':
      return clearUnsent().then((count) => ({ count }));
    case 'cnlClearHistory':
      return clearHistory().then(() => ({}));
    case 'cnlPassword':
      return rememberPassword(msg.ids, msg.password).then(() => ({}));
    default:
      return null;
  }
}

// 戻り値 true: あとで sendResponse する（Chrome の決まり）
export function onMessage(msg: Message, sender: Sender, sendResponse: Respond): true | undefined {
  if (typeof msg?.type === 'string' && EXTENSION_ONLY.has(msg.type) && !fromExtension(sender)) return;
  const tabId = sender.tab?.id;
  if (msg?.type === 'notFound' && tabId != null) {
    enqueue(() => handleNotFound(tabId, msg.contentId));
    return;
  }
  if (msg?.type === 'scanAll') {
    sendResponse(startScan());
    return;
  }
  // ---- JD2 へ送る（Gofile のページの中の画面から、ブリッジを通して届く）----
  if (typeof msg?.type === 'string' && msg.type.startsWith('cnl') && fromGofilePage(sender)) {
    const p = onPageRequest(msg, sender);
    if (!p) return undefined;
    reply(p, sendResponse);
    return true;
  }
  if (msg?.type === 'openOptions' && (fromGofilePage(sender) || fromExtension(sender))) {
    reply(
      browser.runtime.openOptionsPage().then(() => ({})),
      sendResponse,
    );
    return true;
  }
  // 送る設定の画面の「つながるか確かめる」（接続先を渡す）
  if (msg?.type === 'cnlCheck' && fromExtension(sender)) {
    reply(checkCnl(String(msg.url ?? '')), sendResponse);
    return true;
  }
  // JD2 につながるか確かめる（拡張機能の中の設定の画面から）
  if (msg?.type === 'checkJd') {
    reply(checkJd(String(msg.url ?? '')), sendResponse);
    return true;
  }
  // 履歴と済みの記録を消す（ポップアップのボタン）
  if (msg?.type === 'clearLog' || msg?.type === 'clearDone') {
    reply(
      clearRecords(msg.type === 'clearLog' ? 'log' : 'done').then(() => ({})),
      sendResponse,
    );
    return true;
  }
  if (msg?.type === 'password' && tabId != null && typeof msg.contentId === 'string' && msg.contentId) {
    const contentId = msg.contentId;
    enqueue(() => setPassword(tabId, contentId));
    return;
  }
  if (msg?.type === 'passwordDone' && tabId != null) {
    enqueue(() => setPassword(tabId, null));
    return;
  }
  if (msg?.type === 'focusTab' && Number.isInteger(msg.tabId)) {
    browser.tabs
      .update(msg.tabId as number, { active: true })
      .then((t) => t && browser.windows.update(t.windowId, { focused: true }))
      .catch(() => {})
      .finally(() => sendResponse({}));
    return true;
  }
  // loaded・tooMany は、/d/<id> の新しいページが始まるたびに content script が 1 回送る。
  // パスワード待ちの記録はここで消す（まだ待っていれば content script が続けて password を送り直す）。
  // onUpdated の status: 'loading' は、ページの中で URL だけが変わった時（pushState・ハッシュ・戻る）にも
  // 出るので、そちらでは消さない（content script は同じ ID を知らせ直さないので、待っているのに記録が消える）
  if (msg?.type === 'loaded' && tabId != null) {
    enqueue(() => forgetRetry(tabId));
    enqueue(() => setPassword(tabId, null));
    return;
  }
  if (msg?.type === 'tooMany' && tabId != null) {
    enqueue(() => setPassword(tabId, null));
    enqueue(() => handleTooMany(tabId)).then(sendResponse);
    return true;
  }
  if (msg?.type === 'reopen') {
    const entries = Array.isArray(msg.entries) ? (msg.entries as LogEntry[]) : [];
    startReopen(entries, !!msg.focus).then(sendResponse);
    return true;
  }
  if (msg?.type === 'openList') {
    reply(openList(String(msg.text || '')), sendResponse);
    return true;
  }
  // 待ち行列の一時停止・再開・中止（ポップアップ）
  if (msg?.type === 'queuePause' || msg?.type === 'queueResume' || msg?.type === 'queueClear') {
    const run = msg.type === 'queuePause' ? pauseQueue : msg.type === 'queueResume' ? resumeQueue : clearQueue;
    reply(
      run().then(() => ({})),
      sendResponse,
    );
    return true;
  }
  if (msg?.type === 'retryGaveUp') {
    retryGaveUp().then(sendResponse);
    return true;
  }
  if (msg?.type === 'status') {
    getStatus().then(sendResponse);
    return true;
  }
  // 済みの記録の読み込み（拡張機能の中の設定の画面から）。Gofile のページの content script などからは受け付けない
  if (msg?.type === 'importDone') {
    reply(importDone(msg.done), sendResponse);
    return true;
  }
  return undefined;
}
