// 自動の整理（重複と済み）。タブの URL が Gofile のコンテンツに変わった時に動く。
// ブラウザ起動時の復元などで URL の変化が一度にたくさん届くので、
// DEDUPE_DELAY の間に届いた contentId をまとめて、全タブの取得を 1 回で済ませる
import { enqueue, getSettings } from './core';
import { dedupe } from './dedupe';
import { closeDone } from './done';

const DEDUPE_DELAY = 200;
const pending = new Set<string>();
let timer: ReturnType<typeof setTimeout> | undefined;

export function autoCleanSoon(contentId: string): void {
  pending.add(contentId);
  clearTimeout(timer);
  timer = setTimeout(() => {
    const ids = new Set(pending);
    pending.clear();
    enqueue(async () => {
      const { autoDedupe, autoDone } = await getSettings();
      if (autoDedupe) await dedupe(ids);
      if (autoDone) await closeDone(ids);
    });
  }, DEDUPE_DELAY);
}
