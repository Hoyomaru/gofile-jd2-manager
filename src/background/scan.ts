// ---- 手動一括処理（ポップアップの「今すぐ整理」）----
// 重複と済みを閉じたあと、Gofile タブを 1 つずつ確かめて、不存在のタブを閉じる。
import { browser } from 'wxt/browser';
import { contentIdFromUrl, isLoadingTitle, isNotFoundTitle, type ProbeResult } from '@/utils/gofile';
import type { CloseReason, Progress, ScanResult } from '@/utils/tab-cleaner';
import { enqueue, errorText, sleep, type Tab, type TabId } from './core';
import { closeTab, closedReason, trackClosures } from './close';
import { dedupe } from './dedupe';
import { closeDone } from './done';

const LOAD_TIMEOUT = 30_000; // ページ読み込み完了を待つ上限
const PROBE_TIMEOUT = 15_000; // 読み込み後、Gofile の表示が出るのを待つ上限
const CONCURRENCY = 3; // 同時に再読み込みするタブ数

// タブの読み込み完了を待つ。タブが消えたら null。
async function waitComplete(tabId: TabId, timeout: number): Promise<Tab | null> {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const t = await browser.tabs.get(tabId).catch(() => null);
    if (!t) return null;
    if (t.status === 'complete' && !t.discarded) return t;
    await sleep(500);
  }
  return browser.tabs.get(tabId).catch(() => null);
}

// 拡張機能を入れる（読み込み直す）前から開いていたタブには content script がないので、
// 判定の処理（entrypoints/probe.ts。ビルドすると probe.js）を毎回タブに入れて、その戻り値を使う
const runProbe = async (tabId: TabId): Promise<ProbeResult> => {
  const [res] = await browser.scripting.executeScript({ target: { tabId }, files: ['/probe.js'] });
  return (res?.result as ProbeResult | undefined) ?? null;
};

type CheckResult = CloseReason | 'exists' | 'unchecked';

// 1タブを確認する
async function checkTab(tab: Tab): Promise<CheckResult> {
  const tabId = tab.id!;
  const id = contentIdFromUrl(tab.url);
  const wasSleeping = tab.discarded || tab.status === 'unloaded';
  // 確認中にタブが消えた時の扱い。自動処理が閉じたのならその理由、それ以外は確認できなかった扱い
  const gone = (): CheckResult => closedReason(tabId) ?? 'unchecked';
  try {
    if (wasSleeping) await browser.tabs.reload(tabId);
    let t = await waitComplete(tabId, LOAD_TIMEOUT);
    if (!t) return gone();
    if (t.status !== 'complete' || contentIdFromUrl(t.url) !== id) return 'unchecked';

    // Gofile は読み込み完了後に中身を描画するので、不存在表示が出るまで少し待つ。
    // 表示が出なければ「存在する（または判断できない）」として閉じない。
    const justLoaded = wasSleeping || tab.status !== 'complete';
    const end = Date.now() + (justLoaded ? PROBE_TIMEOUT : 0);
    let found = await runProbe(tabId);
    while (found !== 'notFound' && Date.now() < end) {
      // Too many requests なら確認できない。再読み込みは content script に任せ、休止状態にも戻さない
      if (found === 'tooMany') return 'unchecked';
      await sleep(1000);
      t = await browser.tabs.get(tabId).catch(() => null);
      if (!t) return gone();
      if (contentIdFromUrl(t.url) !== id) return 'unchecked';
      // タイトルが読み込み中の "Files · Gofile" 以外になったら描画済みとみなす
      if (!isLoadingTitle(t.title) && !isNotFoundTitle(t.title)) break;
      found = await runProbe(tabId);
    }

    if (found === 'tooMany') return 'unchecked';
    // 閉じられなかった時は、自動処理が先に閉じていないかを確かめる
    if (found === 'notFound') return (await closeTab(t, 'notFound')) ? 'notFound' : gone();
    // 元々休止中で、今見ていないタブは休止状態に戻してメモリを節約する
    if (wasSleeping && !t.active) await browser.tabs.discard(tabId).catch(() => {});
    return 'exists';
  } catch {
    // タブが消えると executeScript などが失敗する
    return gone();
  }
}

// 整理の進み具合。ポップアップを開き直しても表示できるよう保持する。二重実行の判定にも使う
let scanState: Progress | null = null;
export const getScanState = (): Progress | null => scanState;

function reportProgress(): void {
  browser.runtime.sendMessage({ type: 'progress', scan: scanState }).catch(() => {});
}

// 整理を始める。整理はタブが多いと数分かかる。応答を長く待たせると service worker が止められることがあるので、
// 終わるのを待たずに返し、結果（失敗時は error）は lastScan に保存する。ポップアップは storage の変化で表示する
export function startScan(): { busy: true } | { started: true } {
  if (scanState) return { busy: true };
  scanAll()
    .catch((e: unknown) => {
      console.warn(e);
      return browser.storage.local.set({ lastScan: { error: errorText(e), at: Date.now() } });
    })
    .catch((e: unknown) => console.warn(e));
  return { started: true };
}

async function scanAll(): Promise<ScanResult> {
  // ここまでは同期で進むので、startScan から呼んだ時点ですぐ「整理中」になり、二重実行を防げる
  const state: Progress = { done: 0, total: 0 };
  scanState = state;
  trackClosures(true);
  reportProgress();
  try {
    // 重複整理だけは自動の重複整理と同時に動かないよう queue に並べる。
    // 各タブの確認は時間がかかるので queue の外で行い、その間も自動処理（再試行・不存在・重複）を止めない
    const duplicates = (await enqueue(() => dedupe())) ?? 0; // enqueue は失敗時に undefined を返す
    // ダウンロード済みは自動処理のスイッチに関係なく閉じる（手動の整理は全部の判定を使う）
    const doneClosed = (await enqueue(() => closeDone())) ?? 0;
    const tabs = (await browser.tabs.query({})).filter((t) => contentIdFromUrl(t.url) && !t.pinned);
    state.total = tabs.length;
    reportProgress();
    // duplicate: 確認中に自動の重複整理が閉じたタブ
    const counts: Record<CheckResult, number> = { notFound: 0, duplicate: 0, done: 0, exists: 0, unchecked: 0 };
    let i = 0;
    const worker = async () => {
      while (i < tabs.length) {
        counts[await checkTab(tabs[i++]!)]++;
        state.done++;
        reportProgress();
      }
    };
    await Promise.all(Array.from({ length: CONCURRENCY }, worker));
    const result: ScanResult = {
      duplicates: duplicates + counts.duplicate,
      notFound: counts.notFound,
      done: doneClosed + counts.done,
      unchecked: counts.unchecked,
      at: Date.now(),
    };
    await browser.storage.local.set({ lastScan: result });
    return result;
  } finally {
    scanState = null;
    trackClosures(false);
    reportProgress();
  }
}
