// background のどこでも使う小物：設定の読み込み、タブの URL、待ち時間、処理の列。
// どのモジュールも、読み込んだだけでは chrome API を呼ばない（呼ぶのは関数が呼ばれた時だけ）。
import { browser, type Browser } from 'wxt/browser';
import { DEFAULTS, type Settings } from '@/utils/settings';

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

// 処理を 1 本の列に並べる関数を作る（同時に動かすと記録を上書きし合う処理のため）。
// 前の処理が終わってから次を始め、前が失敗しても次は動く。失敗は呼んだ側にそのまま返し、列の中では console.warn に出す
export const serialQueue = () => {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(fn: () => T | Promise<T>): Promise<T> => {
    const next = tail.then(fn, fn);
    tail = next.catch((e: unknown) => console.warn(e));
    return next;
  };
};

// 処理を1本の列に並べて、同時実行による二重クローズを防ぐ。失敗した時は undefined を返す
const runQueued = serialQueue();
// 失敗は列の中で console.warn に出してあるので、ここでは undefined に変えるだけ
export const enqueue = <T>(fn: () => T | Promise<T>): Promise<T | undefined> => runQueued(fn).catch(() => undefined);

// 履歴（log）と済み（done）の読み書きは専用の列に並べる（一括整理は queue の外で動くため、queue とは別にする）
export const withLog: <T>(fn: () => Promise<T>) => Promise<T> = serialQueue();
