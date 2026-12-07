// background のどこでも使う小物：設定の読み込み、タブの URL、待ち時間、処理の列。
// どのモジュールも、読み込んだだけでは chrome API を呼ばない（呼ぶのは関数が呼ばれた時だけ）。
import { browser, type Browser } from 'wxt/browser';
import { DEFAULTS, type Settings } from '@/utils/tab-cleaner';

export type Tab = Browser.tabs.Tab;
export type TabId = number;

export const getSettings = () => browser.storage.sync.get(DEFAULTS) as Promise<Settings>;

// タブの URL は 2 通りに使い分ける。
// - tabUrl(t)（読み込み中なら行き先の pendingUrl）: 重複の整理・件数・開き直し。これから表示される
//   コンテンツで判断したいので、読み込みが終わる前から数に入れる
// - t.url（今表示しているページ）: 不存在の判定（handleNotFound・scanAll・checkTab）。
//   判定はページの中身を見るので、実際に表示されているページの URL と合わせる
export const tabUrl = (t: Tab): string => t.pendingUrl || t.url || '';

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export const errorText = (e: unknown): string => String((e as Error)?.message || e);

// 処理を1本の列に並べて、同時実行による二重クローズを防ぐ。失敗した時は undefined を返す
let queue: Promise<unknown> = Promise.resolve();
export const enqueue = <T>(fn: () => T | Promise<T>): Promise<T | undefined> => {
  const next = queue.then(fn, fn).catch((e: unknown) => {
    console.warn(e);
    return undefined;
  });
  queue = next;
  return next;
};

// 履歴（log）と済み（done）の読み書きは専用の列に並べる（一括整理は queue の外で動くため、queue とは別にする）
let logQueue: Promise<unknown> = Promise.resolve();
export const withLog = <T>(fn: () => Promise<T>): Promise<T> => {
  const next = logQueue.then(fn, fn);
  logQueue = next.catch((e: unknown) => console.warn(e));
  return next;
};
