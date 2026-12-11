// 閉じたタブの履歴（storage.local の log）と、済みの記録（done）の読み書き。
// 書き込みはどれも withLog の列に並べる（書き込みの途中に別の書き込みが割り込んで、内容を書き戻さないように）
import { browser } from 'wxt/browser';
import { withinRetention, type DoneRecord, type LogEntry } from '@/utils/tab-cleaner';
import type { PendingRecord } from '@/utils/jd2';
import { getSettings, withLog } from './core';

// 一括整理で数百タブを閉じても取り消せるよう多めに残す（古いものは保存期間で消える）
const LOG_MAX = 500;

// 期限切れ履歴の削除：1時間ごと、ブラウザ起動時、保存期間を変えた時
export const PRUNE_ALARM = 'pruneLog';

export const getLog = async (): Promise<LogEntry[]> =>
  ((await browser.storage.local.get('log')) as { log?: LogEntry[] }).log ?? [];
export const getDone = async (): Promise<DoneRecord> =>
  ((await browser.storage.local.get('done')) as { done?: DoneRecord }).done ?? {};
// JD2 で落とし終えるのを待っているコンテンツ（書くのは done.ts）
export const getPending = async (): Promise<PendingRecord> =>
  ((await browser.storage.local.get('jdPending')) as { jdPending?: PendingRecord }).jdPending ?? {};

export const addLog = (entry: LogEntry) =>
  withLog(async () => {
    const [log, { retentionDays }] = await Promise.all([getLog(), getSettings()]);
    log.unshift(entry);
    await browser.storage.local.set({ log: withinRetention(log, retentionDays).slice(0, LOG_MAX) });
  });

export const pruneLog = () =>
  withLog(async () => {
    const [log, { retentionDays }] = await Promise.all([getLog(), getSettings()]);
    const kept = withinRetention(log, retentionDays);
    if (kept.length !== log.length) await browser.storage.local.set({ log: kept });
  });

export const removeFromLog = (entry: Pick<LogEntry, 'at' | 'url'>) =>
  withLog(async () => {
    const log = await getLog();
    await browser.storage.local.set({ log: log.filter((e) => !(e.at === entry.at && e.url === entry.url)) });
  });

// 履歴か済みの記録を全部消す（ポップアップ・設定の画面のボタン）。済みを消す時は、JD2 待ちも消す
// （ポップアップが storage を直接書くと、書き込み中の処理が消す前の内容を書き戻してしまうので、ここを通す）
export const clearRecords = (kind: 'log' | 'done') =>
  withLog(() => (kind === 'log' ? browser.storage.local.set({ log: [] }) : browser.storage.local.remove(['done', 'jdPending'])));
