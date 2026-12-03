// background とポップアップで共通の設定と決まりごと（Gofile とは関係ない部分）。
// 既定値や回数を変える時はここだけを直す。storage のキーと形もここにまとめる。

export interface Settings {
  autoNotFound: boolean;
  autoDedupe: boolean;
  autoRetry: boolean;
  // gofile-jd2 で JD2 へ送った（ダウンロード済みの）コンテンツのタブを閉じる
  autoDone: boolean;
  // 「最近閉じたタブ」を残す日数。0 = 期限なし（件数上限のみ）
  retentionDays: number;
}

export const DEFAULTS: Settings = { autoNotFound: true, autoDedupe: true, autoRetry: true, autoDone: true, retentionDays: 7 };
// 「ダウンロード済み」として覚えておく contentId の上限（期限なし。超えたら古いものから消す）
export const DONE_MAX = 20_000;
const DAY = 86_400_000;
// Too many requests を再試行する最大回数（ポップアップの説明文もこの値から作る）
export const RETRY_MAX = 5;

export type CloseReason = 'notFound' | 'duplicate' | 'done';

// storage.local の log（最近閉じたタブ）の 1 件
export interface LogEntry {
  url: string;
  contentId: string | null;
  title: string;
  reason: CloseReason;
  at: number;
}

// storage.local の done（ダウンロード済み）= { contentId: 送った時刻 }
export type DoneRecord = Record<string, number>;

// storage.local の lastScan（前回の手動整理の結果）
export type ScanResult =
  | { duplicates: number; notFound: number; done: number; unchecked: number; at: number; error?: undefined }
  | { error: string; at: number };

// 進み具合（手動整理・開き直し）
export interface Progress {
  done: number;
  total: number;
}

// background の status メッセージの応答
export interface Status {
  total: number;
  duplicates: number;
  sleeping: number;
  retrying: number;
  gaveUp: number;
  password: number;
  passwordTabs: number[];
  doneCount: number;
  scan: Progress | null;
  reopen: Progress | null;
}

// openList メッセージの応答
export type OpenListResult =
  | { busy: true }
  | { error: string }
  | { opened: number; skipped: { open: number; notFound: number; done: number }; unreadable: number };

// tooMany メッセージの応答（off: 自動の再試行がオフ / delay: null で中止 / delay ミリ秒後に再読み込み）
export type TooManyReply = { off: true } | { delay: null; max: number } | { delay: number; attempt: number; max: number };

// 保存期間を過ぎた履歴を取り除く
export const withinRetention = <T extends { at: number }>(log: T[], days: number): T[] =>
  days > 0 ? log.filter((e) => e.at >= Date.now() - days * DAY) : log;

// 「ダウンロード済み」の記録（storage.local の done = { contentId: 時刻 }）にその contentId があるか。
// done は普通のオブジェクトなので、`id in done` や `done[id]` で引くと constructor・toString など
// Object のプロトタイプにある名前も「ある」になる。done を引く時は必ずこれを使う
export const isDone = (done: DoneRecord | null | undefined, id: string): boolean => !!done && Object.hasOwn(done, id);
