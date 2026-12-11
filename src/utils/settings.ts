// background とポップアップで共通の設定と決まりごと（Gofile とは関係ない部分）。
// 既定値や回数を変える時はここだけを直す。storage のキーと形もここにまとめる。

import { type CnlSettings, DEFAULT_CNL_URL } from './cnl';

// 送る時の設定（cnl*）は src/utils/cnl.ts の CnlSettings
export interface Settings extends CnlSettings {
  autoNotFound: boolean;
  autoDedupe: boolean;
  autoRetry: boolean;
  // JD2 へ送り、JD2 で落とし終えた（ダウンロード済みの）コンテンツのタブを閉じる
  autoDone: boolean;
  // JD2 のローカル API（Deprecated Api）の接続先。落とし終えたのを見届けるのに使う。
  // 空 = 見届けない（送れた時にすぐ済みにする）。JD2 につながらない時も、送れた時にすぐ済みにする
  jdApiUrl: string;
  // 「最近閉じたタブ」を残す日数。0 = 期限なし（件数上限のみ）
  retentionDays: number;
  // 待ち行列から開く時、開いている Gofile のタブ（/d/ のタブ、全ウィンドウ）をこの数より増やさない。0 = 上限なし
  openLimit: number;
}

export const DEFAULTS: Settings = {
  autoNotFound: true,
  autoDedupe: true,
  autoRetry: true,
  autoDone: true,
  jdApiUrl: 'http://127.0.0.1:3128',
  retentionDays: 7,
  openLimit: 0,
  // JD2 へ送る（Click'n'Load）
  cnlUrl: DEFAULT_CNL_URL,
  cnlAutoStart: true,
  cnlCloseTab: false,
  cnlDirs: [],
  cnlAutoResend: true,
  cnlWarnDup: true,
};
// ポップアップで選べる上限（0 = 上限なし）
export const OPEN_LIMITS = [0, 5, 10, 20] as const;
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
  scan: Progress | null;
  queue: QueueStatus;
  // JD2 で落とし終えるのを待っているコンテンツの数
  jdPending: number;
}

// ---- 待ち行列（URL をまとめて開く・右クリック・履歴の「すべて開く」）----
// storage.local の openQueue。開いたものから items の先頭を外す。空になったらキーごと消す
export const QUEUE_MAX = 2_000;
export interface QueueItem {
  url: string;
  // 履歴から入れた分（開いたら履歴のこの 1 件を外し、済みでも閉じない。済み・不存在でも開く）
  reopen?: { at: number; url: string };
}
export interface OpenQueue {
  items: QueueItem[];
  paused: boolean;
}
// ポップアップに出す待ち行列の状況（waiting: 開いている Gofile のタブが上限に達して待っている）
export interface QueueStatus {
  remaining: number;
  paused: boolean;
  waiting: boolean;
  limit: number;
}

// openList メッセージの応答（queued: 待ち行列に入れた数）
export interface OpenSkipped {
  open: number; // もう開いている（一覧の中で同じ contentId が 2 回目以降のものも）
  queued: number; // もう待ち行列にある
  notFound: number; // 履歴で不存在
  done: number; // 済み
  full: number; // 待ち行列の上限（QUEUE_MAX）を超えた
}
export type OpenListResult = { error: string } | { queued: number; skipped: OpenSkipped; unreadable: number };

// tooMany メッセージの応答（off: 自動の再試行がオフ / delay: null で中止 / delay ミリ秒後に再読み込み）
export type TooManyReply = { off: true } | { delay: null; max: number } | { delay: number; attempt: number; max: number };

// 保存期間を過ぎた履歴を取り除く
export const withinRetention = <T extends { at: number }>(log: T[], days: number): T[] =>
  days > 0 ? log.filter((e) => e.at >= Date.now() - days * DAY) : log;

// 「ダウンロード済み」の記録（storage.local の done = { contentId: 時刻 }）にその contentId があるか。
// done は普通のオブジェクトなので、`id in done` や `done[id]` で引くと constructor・toString など
// Object のプロトタイプにある名前も「ある」になる。done を引く時は必ずこれを使う
export const isDone = (done: DoneRecord | null | undefined, id: string): boolean => !!done && Object.hasOwn(done, id);

// まとめて開いた結果の文。ポップアップの「URL をまとめて開く」と、右クリックで開いた時のページへの知らせで使う
export function openResultText(r: OpenListResult | null | undefined): string {
  if (!r) return '開けませんでした（応答がありません）。拡張機能を再読み込みしてから、もう一度試してください。';
  if ('error' in r) return `開けませんでした（${r.error}）。`;
  const skip = [
    r.skipped.open && `開いている ${r.skipped.open}`,
    r.skipped.queued && `待ち行列にある ${r.skipped.queued}`,
    r.skipped.notFound && `不存在 ${r.skipped.notFound}`,
    r.skipped.done && `済み ${r.skipped.done}`,
    r.skipped.full && `上限（${QUEUE_MAX} 件）を超えた ${r.skipped.full}`,
  ].filter(Boolean);
  let text = r.queued ? `${r.queued} 件を待ち行列に入れました` : '開くものはありませんでした';
  if (skip.length) text += `。飛ばした分：${skip.join('・')}`;
  if (r.unreadable) text += `。読み取れなかった行 ${r.unreadable} 件`;
  return text;
}

// ---- 済みの記録の書き出し・読み込み ----
// 拡張機能を入れ直したり、読み込むフォルダを移したりすると storage は空になるので、ファイルに書き出して持ち越す
export const DONE_EXPORT_FORMAT = 'gofile-jd2-manager/done';
export interface DoneExport {
  format: typeof DONE_EXPORT_FORMAT;
  version: 1;
  exportedAt: number;
  count: number;
  done: DoneRecord;
}

export const makeDoneExport = (done: DoneRecord, now = Date.now()): DoneExport => ({
  format: DONE_EXPORT_FORMAT,
  version: 1,
  exportedAt: now,
  count: Object.keys(done).length,
  done,
});

// 読み込んだ JSON から済みの記録を取り出す。書き出した形と、中身だけ（{ contentId: 時刻 }）の形を受け付ける。
// ID（英数字）と時刻（正の数）の形が違うものは捨てて invalid に数える。どちらの形でもなければ null
export function parseDoneExport(data: unknown): { done: DoneRecord; invalid: number } | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  let body: unknown = data;
  if ('format' in data) {
    const d = data as Partial<DoneExport>;
    if (d.format !== DONE_EXPORT_FORMAT || d.version !== 1) return null;
    body = d.done;
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const done: DoneRecord = {};
  let invalid = 0;
  for (const [id, at] of Object.entries(body)) {
    if (/^[A-Za-z0-9]+$/.test(id) && typeof at === 'number' && Number.isFinite(at) && at > 0) done[id] = at;
    else invalid++;
  }
  return { done, invalid };
}

// 新しい時刻を残して合わせ、max を超えたら古いものから消す。added・updated は消す前に数える
export function mergeDone(
  current: DoneRecord,
  incoming: DoneRecord,
  max = DONE_MAX,
): { done: DoneRecord; added: number; updated: number } {
  const merged: DoneRecord = { ...current };
  let added = 0;
  let updated = 0;
  for (const [id, at] of Object.entries(incoming)) {
    if (!isDone(merged, id)) {
      merged[id] = at;
      added++;
    } else if (at > merged[id]!) {
      merged[id] = at;
      updated++;
    }
  }
  return { done: capDone(merged, max), added, updated };
}

// 件数が max を超えたら、時刻の古いものから消す
export function capDone(done: DoneRecord, max = DONE_MAX): DoneRecord {
  const entries = Object.entries(done);
  if (entries.length <= max) return done;
  return Object.fromEntries(entries.sort((a, b) => b[1] - a[1]).slice(0, max));
}
