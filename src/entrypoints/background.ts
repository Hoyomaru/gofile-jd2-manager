import { browser, type Browser } from 'wxt/browser';
import { defineBackground } from 'wxt/utils/define-background';
import { contentIdFromUrl, isLoadingTitle, isNotFoundTitle, parseGofileList, type ProbeResult } from '@/utils/gofile';
import {
  DEFAULTS, RETRY_MAX, withinRetention, isDone, capDone, mergeDone, openResultText, parseDoneExport,
  type CloseReason, type DoneRecord, type LogEntry, type OpenListResult, type Progress, type ScanResult,
  type Settings, type Status, type TooManyReply,
} from '@/utils/tab-cleaner';

type Tab = Browser.tabs.Tab;
type TabId = number;

// ビルドの時に WXT がこのファイルを読み込む（main の外のコードはビルド中にも動く）ので、
// chrome API を呼ぶ処理とリスナーの登録はすべて main() の中で行う。ここより下の関数と状態は、呼ばれるまで何もしない。
export default defineBackground({
  type: 'module',
  main,
});

// 一括整理で数百タブを閉じても取り消せるよう多めに残す（古いものは保存期間で消える）
const LOG_MAX = 500;

const getSettings = () => browser.storage.sync.get(DEFAULTS) as Promise<Settings>;
// タブの URL は 2 通りに使い分ける。
// - tabUrl(t)（読み込み中なら行き先の pendingUrl）: 重複の整理・件数・開き直し。これから表示される
//   コンテンツで判断したいので、読み込みが終わる前から数に入れる
// - t.url（今表示しているページ）: 不存在の判定（handleNotFound・scanAll・checkTab）。
//   判定はページの中身を見るので、実際に表示されているページの URL と合わせる
const tabUrl = (t: Tab): string => t.pendingUrl || t.url || '';

// 処理を1本の列に並べて、同時実行による二重クローズを防ぐ。失敗した時は undefined を返す
let queue: Promise<unknown> = Promise.resolve();
const enqueue = <T>(fn: () => T | Promise<T>): Promise<T | undefined> => {
  const next = queue.then(fn, fn).catch((e: unknown) => { console.warn(e); return undefined; });
  queue = next;
  return next;
};

// 履歴（log）と済み（done）の読み書きは専用の列に並べる（一括整理は queue の外で動くため、queue とは別にする）
let logQueue: Promise<unknown> = Promise.resolve();
const withLog = <T>(fn: () => Promise<T>): Promise<T> => {
  const next = logQueue.then(fn, fn);
  logQueue = next.catch((e: unknown) => console.warn(e));
  return next;
};

const getLog = async (): Promise<LogEntry[]> =>
  ((await browser.storage.local.get('log')) as { log?: LogEntry[] }).log ?? [];
const getDone = async (): Promise<DoneRecord> =>
  ((await browser.storage.local.get('done')) as { done?: DoneRecord }).done ?? {};

const addLog = (entry: LogEntry) => withLog(async () => {
  const [log, { retentionDays }] = await Promise.all([getLog(), getSettings()]);
  log.unshift(entry);
  await browser.storage.local.set({ log: withinRetention(log, retentionDays).slice(0, LOG_MAX) });
});

const pruneLog = () => withLog(async () => {
  const [log, { retentionDays }] = await Promise.all([getLog(), getSettings()]);
  const kept = withinRetention(log, retentionDays);
  if (kept.length !== log.length) await browser.storage.local.set({ log: kept });
});

// 手動整理の間にこの拡張機能が閉じたタブと、その理由。
// 整理中のタブを自動処理（content script からの不存在報告や自動の重複整理）が先に閉じた時に、
// checkTab が「確認できなかった」ではなく本当の理由で数えるために使う。
const closedDuringScan = new Map<TabId, CloseReason>();

async function closeTab(tab: Tab, reason: CloseReason): Promise<boolean> {
  const tabId = tab.id!;
  // remove の完了を待つ間に checkTab がタブの消失に気づくことがあるので、先に記録する
  const mark = !!scanState && !closedDuringScan.has(tabId);
  if (mark) closedDuringScan.set(tabId, reason);
  try {
    await browser.tabs.remove(tabId);
    const url = tabUrl(tab);
    await addLog({ url, contentId: contentIdFromUrl(url), title: tab.title || '', reason, at: Date.now() });
    return true;
  } catch {
    if (mark) closedDuringScan.delete(tabId);
    return false; // 既に閉じられていた等
  }
}

// ---- 重複整理 ----
// Gofile タブを contentId ごとにまとめる。onlyIds を渡すとその contentId だけ。
function groupByContent(tabs: Tab[], onlyIds: Set<string> | null = null): Map<string, Tab[]> {
  const groups = new Map<string, Tab[]>();
  for (const t of tabs) {
    const id = contentIdFromUrl(tabUrl(t));
    if (!id || (onlyIds && !onlyIds.has(id))) continue;
    const list = groups.get(id);
    if (list) list.push(t);
    else groups.set(id, [t]);
  }
  return groups;
}

// 同じ contentId のタブのうち「最初に開いたタブ」(= tab.id が最小) を残す。
// ピン留めタブは閉じない。ピン留めが含まれる場合はそれを優先して残す。
// 実際の整理（dedupe）とポップアップの件数（getStatus）は、この決まりを共通で使う。
function splitDuplicates(list: Tab[]): { keep: Tab; dups: Tab[] } {
  const sorted = [...list].sort((a, b) => (Number(b.pinned) - Number(a.pinned)) || (a.id! - b.id!));
  return { keep: sorted[0]!, dups: sorted.slice(1).filter((t) => !t.pinned) };
}

async function dedupe(onlyIds: Set<string> | null = null): Promise<number> {
  const groups = groupByContent(await browser.tabs.query({}), onlyIds);
  let closed = 0;
  for (const list of groups.values()) {
    const { keep, dups } = splitDuplicates(list);
    if (!dups.length) continue;
    const activeDup = dups.find((t) => t.active);
    if (activeDup) await switchToKept(keep, activeDup);
    for (const t of dups) if (await closeTab(t, 'duplicate')) closed++;
  }
  return closed;
}

// 選ばれていた重複タブを閉じる前に、残すタブへ切り替える。
// tab.active は「そのウィンドウで選ばれている」だけなので、別のウィンドウへ移るのは
// いま見ているウィンドウ（最後にフォーカスしたウィンドウ）のタブだった時だけにする。
async function switchToKept(keep: Tab, activeDup: Tab): Promise<void> {
  if (keep.windowId === activeDup.windowId) {
    await browser.tabs.update(keep.id!, { active: true }).catch(() => {});
    return;
  }
  const focused = await browser.windows.getLastFocused().catch(() => null);
  if (focused?.id !== activeDup.windowId) return; // 後ろのウィンドウ：閉じるだけ（Chrome が隣のタブを選ぶ）
  await browser.tabs.update(keep.id!, { active: true }).catch(() => {});
  await browser.windows.update(keep.windowId, { focused: true }).catch(() => {});
}

// ---- ダウンロード済み（gofile-jd2 で JD2 へ送ったコンテンツ）----
// storage.local の done に { contentId: 送った時刻 } で覚える。期限なし、DONE_MAX を超えたら古いものから消す。
// #file= 付き（フォルダの一部のファイルだけ送った）は覚えない。フォルダ全体を済みにすると、
// 残りのファイルを取りに戻れなくなるため。
const markDone = (urls: string[], senderTabId: TabId | undefined) => withLog(async () => {
  const ids = urls.filter((u) => !/#file=/i.test(u)).map(contentIdFromUrl).filter((id): id is string => !!id);
  if (!ids.length) return;
  // 送ったタブ自身は閉じない（そのまま残りの操作を続けられるように）
  // （送ってすぐ閉じたタブは覚えない）
  if (senderTabId != null && await browser.tabs.get(senderTabId).catch(() => null)) await allowDone(senderTabId);
  const done = await getDone();
  const now = Date.now();
  for (const id of ids) done[id] = now;
  await browser.storage.local.set({ done: capDone(done) });
});

// 書き出したファイルから読み込んだ済みの記録を合わせる（読み込みの画面から）。
// 中身はここでも確かめる（ページを通さずに届いた形でも、壊れた記録を入れないように）
const importDone = (data: unknown) => withLog(async () => {
  const parsed = parseDoneExport(data);
  if (!parsed) return { error: '済みの記録の形ではありません' };
  const { done, added, updated } = mergeDone(await getDone(), parsed.done);
  if (added || updated) await browser.storage.local.set({ done });
  const total = Object.keys(done).length;
  return parsed.invalid ? { added, updated, total, invalid: parsed.invalid } : { added, updated, total };
});

// 済みでも閉じないタブ（履歴から開き直したタブ・送ったタブ）。そのタブが開いている間だけ有効。
// service worker が止まっても残るよう storage.session にも置き、すぐ効くようメモリにも持つ
const allowedTabs = new Set<TabId>();
let allowedLoaded = false;
async function loadAllowed(): Promise<void> {
  if (allowedLoaded) return;
  const { allowDone = [] } = (await browser.storage.session.get('allowDone')) as { allowDone?: TabId[] };
  for (const id of allowDone) allowedTabs.add(id);
  allowedLoaded = true;
}
async function allowDone(tabId: TabId): Promise<void> {
  await loadAllowed();
  allowedTabs.add(tabId);
  await browser.storage.session.set({ allowDone: [...allowedTabs] });
}
async function forgetAllowed(tabId: TabId): Promise<void> {
  await loadAllowed();
  if (!allowedTabs.delete(tabId)) return;
  await browser.storage.session.set({ allowDone: [...allowedTabs] });
}

// 履歴をたどって開いたタブか（戻る・進む、「閉じたタブを開く」(Ctrl+Shift+T)、ブラウザ起動時の復元）。
// どれも利用者がわざと開き直したものなので、済みでも閉じない。
// - まだ読み込んでいない・休止中のタブ: 起動時に復元したまま開いていないタブか、前から開いていたタブ。閉じない
// - 読み込み中で行き先がまだ決まっていない: 新しく開いたものとして扱う
// - 読めない時（ページを読む権限がないなど）: 新しく開いたものとして扱う
async function openedFromHistory(tab: Tab): Promise<boolean> {
  if (tab.status === 'unloaded' || tab.discarded) return true;
  if (tab.pendingUrl) return false;
  const res = await browser.scripting.executeScript({
    target: { tabId: tab.id! },
    injectImmediately: true,
    func: () => {
      // Navigation API（Chrome 123 以降）は、戻るでキャッシュから出したページも数える
      const a = (globalThis as { navigation?: { activation?: { navigationType?: string } } })
        .navigation?.activation?.navigationType;
      if (a) return a === 'traverse';
      return (performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined)?.type === 'back_forward';
    },
  }).catch(() => null);
  return res?.[0]?.result === true;
}

// 済みのコンテンツのタブを閉じる。ピン留め・残すタブ・履歴をたどって開いたタブは閉じない。
// onlyIds を渡すとその contentId だけ。
async function closeDone(onlyIds: Set<string> | null = null): Promise<number> {
  const done = await getDone();
  await loadAllowed();
  let closed = 0;
  for (const t of await browser.tabs.query({})) {
    const id = contentIdFromUrl(tabUrl(t));
    if (!id || !isDone(done, id) || (onlyIds && !onlyIds.has(id))) continue;
    if (t.pinned || allowedTabs.has(t.id!)) continue;
    if (await openedFromHistory(t)) {
      await allowDone(t.id!); // このタブを開いている間は、もう聞かない
      continue;
    }
    if (await closeTab(t, 'done')) closed++;
  }
  return closed;
}

// ---- 不存在タブ（content script からの報告）----
async function handleNotFound(tabId: TabId, contentId: unknown): Promise<void> {
  const { autoNotFound } = await getSettings();
  if (!autoNotFound) return;
  const tab = await browser.tabs.get(tabId).catch(() => null);
  // 報告後に別ページへ移動していたら閉じない
  if (!tab || tab.pinned || contentIdFromUrl(tab.url) !== contentId) return;
  await closeTab(tab, 'notFound');
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// ---- Too many requests の再試行（content script からの問い合わせ）----
// 待ち時間は 10秒 → 20秒 → 40秒… と倍にしていく（±20% ばらつかせる）。
// さらに全タブで再読み込みの時刻を RETRY_GAP ずつずらし、一斉に再アクセスしないようにする。
// 実際の待機と再読み込みはタブ側（content script）で行う（service worker は止まることがあるため）。
const RETRY_BASE = 10_000;
const RETRY_GAP = 2_000;
const RETRY_RESET = 10 * 60_000; // 最後の再試行からこれだけ経ったら回数を数え直す

// storage.session の retry = { tabId: 記録 }
interface RetryRecord { attempt: number; at: number; gaveUp?: boolean }
type RetryMap = Record<string, RetryRecord>;

async function handleTooMany(tabId: TabId): Promise<TooManyReply> {
  const { autoRetry } = await getSettings();
  if (!autoRetry) return { off: true };
  const { retry = {}, nextSlot = 0 } =
    (await browser.storage.session.get(['retry', 'nextSlot'])) as { retry?: RetryMap; nextSlot?: number };
  const now = Date.now();
  const prev = retry[tabId];
  const attempt = prev && now - prev.at < RETRY_RESET ? prev.attempt + 1 : 1;
  if (prev && attempt > RETRY_MAX) {
    // あきらめる（タブは閉じない）。ポップアップで数えてまとめて再試行できるよう、印を付けておく。
    // 回数と時刻は変えないので、RETRY_RESET が過ぎるまでは手で再読み込みしても中止のまま
    retry[tabId] = { ...prev, gaveUp: true };
    await browser.storage.session.set({ retry });
    return { delay: null, max: RETRY_MAX };
  }
  const backoff = RETRY_BASE * 2 ** (attempt - 1) * (0.8 + Math.random() * 0.4);
  const at = Math.max(now + backoff, nextSlot);
  retry[tabId] = { attempt, at };
  await browser.storage.session.set({ retry, nextSlot: at + RETRY_GAP });
  return { delay: Math.round(at - now), attempt, max: RETRY_MAX };
}

async function forgetRetry(tabId: TabId): Promise<void> {
  const { retry = {} } = (await browser.storage.session.get('retry')) as { retry?: RetryMap };
  if (!Object.hasOwn(retry, tabId)) return;
  delete retry[tabId];
  await browser.storage.session.set({ retry });
}

// ---- パスワード待ち（content script からの報告）----
// storage.session の password に { tabId: contentId } で覚える。入力して中身が出た・別の ID へ移った・
// 新しいページが始まった（content script の loaded・tooMany）・タブを閉じたら消す。
type PasswordMap = Record<string, string>;
async function setPassword(tabId: TabId, contentId: string | null): Promise<void> {
  const { password = {} } = (await browser.storage.session.get('password')) as { password?: PasswordMap };
  if (contentId) password[tabId] = contentId;
  else if (Object.hasOwn(password, tabId)) delete password[tabId];
  else return;
  await browser.storage.session.set({ password });
}

// ---- 履歴から開き直す ----
// 同じ contentId のタブが既に開いていれば新しく開かずそこを使う。
// まとめて開く時は REOPEN_GAP ずつ間隔をあけて、Too many requests を起こしにくくする。
const REOPEN_GAP = 1_500;
// 開き直しの進み具合。ポップアップを開き直しても表示でき、二重実行の判定にも使う
let reopenState: Progress | null = null;

function reportReopen(): void {
  browser.runtime.sendMessage({ type: 'reopenProgress', reopen: reopenState }).catch(() => {});
}

const removeFromLog = (entry: Pick<LogEntry, 'at' | 'url'>) => withLog(async () => {
  const log = await getLog();
  await browser.storage.local.set({ log: log.filter((e) => !(e.at === entry.at && e.url === entry.url)) });
});

async function reopen(entries: LogEntry[], focus: boolean): Promise<void> {
  const tabs = await browser.tabs.query({});
  const openIds = new Map<string, Tab>();
  for (const t of tabs) {
    const id = contentIdFromUrl(tabUrl(t));
    if (id && !openIds.has(id)) openIds.set(id, t);
  }
  const done = new Set<string>();
  let opened = 0;
  for (const e of entries) {
    const id = e.contentId || contentIdFromUrl(e.url);
    const key = id || e.url;
    const existing = id ? openIds.get(id) : undefined;
    if (existing) {
      await allowDone(existing.id!);
      if (focus) {
        await browser.tabs.update(existing.id!, { active: true }).catch(() => {});
        await browser.windows.update(existing.windowId, { focused: true }).catch(() => {});
      }
    } else if (!done.has(key)) {
      if (opened++ > 0) await sleep(REOPEN_GAP);
      const tab = await browser.tabs.create({ url: e.url, active: focus });
      await allowDone(tab.id!);
    }
    done.add(key);
    // 開き直した分は履歴から外す（途中で止まっても、開いた分だけ消える）
    await removeFromLog(e);
    if (reopenState) reopenState.done++;
    reportReopen();
  }
}

// ---- URL をまとめて開く（ポップアップに貼った一覧・右クリックで拾ったリンク）----
// 飛ばすもの: すでに開いている（一覧の中で同じ contentId が 2 回目以降のものも含む）・履歴で不存在・済み。
// 開くのは履歴の「すべて開く」と同じ列で、同じ間隔をあけて後ろで開く。開き始める前に件数を返す。
// bareIds: ID だけの行も受け付けるか（utils/gofile.ts の parseGofileList を参照）
async function openList(text: string, { bareIds = true } = {}): Promise<OpenListResult> {
  if (reopenState) return { busy: true };
  const { urls, skipped: unreadable } = parseGofileList(text, { bareIds });
  const [stored, tabs] = await Promise.all([
    browser.storage.local.get(['log', 'done']) as Promise<{ log?: LogEntry[]; done?: DoneRecord }>,
    browser.tabs.query({}),
  ]);
  if (reopenState) return { busy: true }; // 待っている間に別の開き直しが始まった
  const { log = [], done = {} } = stored;
  const notFound = new Set(log.filter((e) => e.reason === 'notFound').map((e) => e.contentId || contentIdFromUrl(e.url)));
  const open = new Set(tabs.map((t) => contentIdFromUrl(tabUrl(t))).filter(Boolean));
  const skipped = { open: 0, notFound: 0, done: 0 };
  const toOpen: string[] = [];
  for (const url of urls) {
    const id = contentIdFromUrl(url)!; // parseGofileList が出す URL はどれも読める（テストで見張っている）
    if (open.has(id)) skipped.open++;
    else if (notFound.has(id)) skipped.notFound++;
    else if (isDone(done, id)) skipped.done++;
    else { toOpen.push(url); open.add(id); }
  }
  if (toOpen.length) {
    const state: Progress = { done: 0, total: toOpen.length };
    reopenState = state;
    reportReopen();
    (async () => {
      for (const [i, url] of toOpen.entries()) {
        if (i > 0) await sleep(REOPEN_GAP);
        await browser.tabs.create({ url, active: false }).catch((e: unknown) => console.warn(e));
        state.done++;
        reportReopen();
      }
    })().catch((e: unknown) => console.warn(e)).finally(() => { reopenState = null; reportReopen(); });
  }
  return { opened: toOpen.length, skipped, unreadable };
}

// ---- 右クリックメニュー「Gofile のリンクをまとめて開く」----
// リンクの上ならそのリンク 1 つ。それ以外は、選択範囲があればその中のリンクと文字、なければページ全体のリンクを拾う。
// ページの中を読むのは右クリックした時だけ（activeTab）。読めないページ（chrome:// など）では選択した文字だけを使う。
const MENU_ID = 'openGofileLinks';

// ページの中で動く（executeScript の func。外の変数を使わない）。
// 選択範囲（なければページ全体）のリンク先と、選択した文字を 1 行ずつ返す
function collectLinks(): string {
  const sel = getSelection();
  const lines: string[] = [];
  if (sel && sel.rangeCount && !sel.isCollapsed) {
    for (let i = 0; i < sel.rangeCount; i++) {
      for (const a of sel.getRangeAt(i).cloneContents().querySelectorAll<HTMLAnchorElement>('a[href]')) lines.push(a.href);
    }
    // 範囲の中に部分的に入ったリンク（リンクの文字の途中から選んだ時）
    for (let i = 0; i < sel.rangeCount; i++) {
      const node = sel.getRangeAt(i).commonAncestorContainer;
      const el = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
      const a = el?.closest<HTMLAnchorElement>('a[href]');
      if (a) lines.push(a.href);
    }
    lines.push(sel.toString());
  } else {
    for (const a of document.querySelectorAll<HTMLAnchorElement>('a[href]')) lines.push(a.href);
  }
  return lines.join('\n');
}

// 前の開き直しが終わるのを待ってから開く（右クリックには結果を返す先がないので、断らずに待つ）
// 続けて何回か頼まれた時に、空いた瞬間に取り合って後の分が断られないよう、頼まれた順に 1 本の列に並べる。
// 拾うのは文章なので、ID だけの行は受け付けない（「Mirror1」のような語を開かないように）
const MENU_WAIT_MAX = 30 * 60_000;
let menuChain: Promise<unknown> = Promise.resolve();
function openListWhenFree(text: string): Promise<OpenListResult | undefined> {
  const run = async (): Promise<OpenListResult | undefined> => {
    for (const end = Date.now() + MENU_WAIT_MAX; Date.now() < end; await sleep(1000)) {
      if (reopenState) continue;
      const r = await openList(text, { bareIds: false });
      if (!('busy' in r)) return r; // 履歴の「すべて開く」などが先に始まっていたら、また待つ
    }
    return undefined;
  };
  const next = menuChain.then(run, run);
  menuChain = next.catch(() => {});
  return next;
}

async function handleMenuClick(info: Browser.contextMenus.OnClickData, tab?: Tab): Promise<OpenListResult | undefined> {
  if (info.menuItemId !== MENU_ID) return undefined;
  let text = info.linkUrl || '';
  if (!text && tab?.id != null) {
    const res = await browser.scripting.executeScript({ target: { tabId: tab.id, frameIds: [info.frameId ?? 0] }, func: collectLinks })
      .catch(() => null);
    text = res?.[0]?.result || '';
  }
  if (!text) text = info.selectionText || '';
  if (!text) {
    if (tab?.id != null) showToast(tab.id, NO_LINKS);
    return undefined;
  }
  const r = await openListWhenFree(text);
  // 右クリックには結果を返す先がないので、右クリックしたページに出す（読めないページでは出さない）。
  // 拾うのはページのリンクと文字なので、Gofile 以外のリンクなどを「読み取れなかった行」としては数えない
  if (r && tab?.id != null) {
    showToast(tab.id, !('opened' in r) ? openResultText(r)
      : !r.opened && !hasSkipped(r) ? NO_LINKS
      : openResultText({ ...r, unreadable: 0 }));
  }
  return r;
}

const NO_LINKS = 'Gofile のリンクは見つかりませんでした';
const hasSkipped = (r: { skipped: Record<string, number> }) => Object.values(r.skipped).some(Boolean);

// 右クリックしたページの右下に、結果を数秒だけ出す（activeTab で入れる。chrome:// などでは失敗するので出さない）
function showToast(tabId: TabId, message: string): void {
  browser.scripting.executeScript({ target: { tabId }, func: toastInPage, args: [message] }).catch(() => {});
}

// ページの中で動く（executeScript の func。外の変数を使わない）。
// ページの CSS の影響を受けないよう shadow root の中に作り、前の知らせが残っていれば置き換える
function toastInPage(message: string): void {
  const ID = 'gofile-tab-cleaner-toast';
  document.getElementById(ID)?.remove();
  const host = document.createElement('div');
  host.id = ID;
  host.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:2147483647;';
  const root = host.attachShadow({ mode: 'open' });
  const box = document.createElement('div');
  box.setAttribute('role', 'status');
  box.textContent = `Gofile Tab Cleaner：${message}`;
  box.style.cssText = [
    'max-width:360px', 'padding:10px 14px', 'border-radius:8px', 'font:13px/1.5 system-ui,sans-serif',
    'color:#fff', 'background:#1d2228', 'box-shadow:0 2px 10px rgba(0,0,0,.3)',
  ].join(';');
  root.append(box);
  document.documentElement.append(host);
  setTimeout(() => host.remove(), 6000);
}

declare global {
  // 確認用（service worker から直接呼べるように。E2E テストでも使う）
  var handleMenuClick: (info: Browser.contextMenus.OnClickData, tab?: Tab) => Promise<OpenListResult | undefined>;
}

// ---- 再試行を中止したタブをもう一度試す（ポップアップのボタン）----
// 中止の印を消して回数を数え直し、REOPEN_GAP ずつ間隔をあけて再読み込みする。
// 読み込んだ後は、また Too many requests なら content script が 1 回目から再試行を問い合わせる。
let retryingGaveUp = false;

async function retryGaveUp(): Promise<void> {
  const tabIds = (await enqueue(async () => {
    const { retry = {} } = (await browser.storage.session.get('retry')) as { retry?: RetryMap };
    const ids = Object.keys(retry).filter((k) => retry[k]!.gaveUp).map(Number);
    for (const id of ids) delete retry[id];
    await browser.storage.session.set({ retry });
    return ids;
  })) ?? []; // enqueue は失敗時に undefined を返す
  let reloaded = 0;
  for (const id of tabIds) {
    if (reloaded++ > 0) await sleep(REOPEN_GAP);
    await browser.tabs.reload(id).catch(() => {});
  }
}

// ---- 手動一括処理 ----
const LOAD_TIMEOUT = 30_000;  // ページ読み込み完了を待つ上限
const PROBE_TIMEOUT = 15_000; // 読み込み後、Gofile の表示が出るのを待つ上限
const CONCURRENCY = 3;        // 同時に再読み込みするタブ数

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
  const gone = (): CheckResult => closedDuringScan.get(tabId) ?? 'unchecked';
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

// 整理の進み具合。ポップアップを開き直しても表示できるよう保持する。
let scanState: Progress | null = null;

function reportProgress(): void {
  browser.runtime.sendMessage({ type: 'progress', scan: scanState }).catch(() => {});
}

async function scanAll(): Promise<ScanResult> {
  const state: Progress = { done: 0, total: 0 };
  scanState = state;
  closedDuringScan.clear();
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
    closedDuringScan.clear();
    reportProgress();
  }
}

// 今開いている Gofile タブの状況（ポップアップ用）
async function getStatus(): Promise<Status> {
  return { ...await getTabStatus(), doneCount: Object.keys(await getDone()).length };
}

// タブの状況だけ。バッジはタブが変わるたびに数えるので、済みの記録（最大 2 万件）は読まない
async function getTabStatus(): Promise<Omit<Status, 'doneCount'>> {
  const tabs = (await browser.tabs.query({})).filter((t) => contentIdFromUrl(tabUrl(t)));
  // 閉じられる重複タブの数（ピン留めは閉じないので数えない）
  let duplicates = 0;
  for (const list of groupByContent(tabs).values()) duplicates += splitDuplicates(list).dups.length;
  const sleeping = (t: Tab) => t.discarded || t.status === 'unloaded';
  // 再試行の記録は、今も開いている Gofile タブの分だけ数える
  const { retry = {} } = (await browser.storage.session.get('retry')) as { retry?: RetryMap };
  const inRetry = tabs.filter((t) => retry[t.id!]);
  // パスワード待ちも、今も同じコンテンツを開いているタブの分だけ数える
  const { password = {} } = (await browser.storage.session.get('password')) as { password?: PasswordMap };
  const passwordTabs = tabs.filter((t) => password[t.id!] && password[t.id!] === contentIdFromUrl(tabUrl(t))).map((t) => t.id!);
  return {
    total: tabs.length,
    duplicates,
    sleeping: tabs.filter(sleeping).length,
    // 休止したタブは待機の時計も止まっているので、再試行待ちには数えない
    retrying: inRetry.filter((t) => !retry[t.id!]!.gaveUp && !sleeping(t)).length,
    gaveUp: inRetry.filter((t) => retry[t.id!]!.gaveUp).length,
    password: passwordTabs.length,
    passwordTabs,
    scan: scanState,
    reopen: reopenState,
  };
}

// ---- メッセージ ----
// content script・ポップアップから届く形。type ごとに中身を確かめてから使う
type Message = { type?: unknown; [key: string]: unknown };
type Sender = Browser.runtime.MessageSender;
type Respond = (response?: unknown) => void;

// 戻り値 true: あとで sendResponse する（Chrome の決まり）
function onMessage(msg: Message, sender: Sender, sendResponse: Respond): true | undefined {
  const tabId = sender.tab?.id;
  if (msg?.type === 'notFound' && tabId != null) {
    enqueue(() => handleNotFound(tabId, msg.contentId));
    return;
  }
  if (msg?.type === 'scanAll') {
    if (scanState) { sendResponse({ busy: true }); return; }
    scanState = { done: 0, total: 0 }; // すぐに「整理中」にして二重実行を防ぐ
    // 整理はタブが多いと数分かかる。応答を長く待たせると service worker が止められることがあるので、
    // すぐに応答し、結果（失敗時は error）は lastScan に保存する。ポップアップは storage の変化で表示する
    scanAll().catch((e: unknown) => {
      console.warn(e);
      return browser.storage.local.set({ lastScan: { error: String((e as Error)?.message || e), at: Date.now() } });
    }).catch((e: unknown) => console.warn(e));
    sendResponse({ started: true });
    return;
  }
  if (msg?.type === 'sent' && Array.isArray(msg.urls)) {
    markDone(msg.urls.filter((u): u is string => typeof u === 'string'), tabId);
    return;
  }
  // 履歴と済みの記録を消す（ポップアップのボタン）。ほかの読み書きの途中に割り込まないよう withLog に並べる
  // （ポップアップが storage を直接書くと、書き込み中の処理が消す前の内容を書き戻してしまう）
  if (msg?.type === 'clearLog' || msg?.type === 'clearDone') {
    const clear = msg.type === 'clearLog'
      ? () => browser.storage.local.set({ log: [] })
      : () => browser.storage.local.remove('done');
    withLog(clear).then(() => sendResponse({}), (e: unknown) => sendResponse({ error: String((e as Error)?.message || e) }));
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
    browser.tabs.update(msg.tabId as number, { active: true })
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
    if (reopenState) { sendResponse({ busy: true }); return; }
    const entries = Array.isArray(msg.entries) ? (msg.entries as LogEntry[]) : [];
    reopenState = { done: 0, total: entries.length };
    reportReopen();
    reopen(entries, !!msg.focus)
      .catch((e: unknown) => console.warn(e))
      .finally(() => { reopenState = null; reportReopen(); sendResponse({}); });
    return true;
  }
  if (msg?.type === 'openList') {
    openList(String(msg.text || '')).then(sendResponse, (e: unknown) => sendResponse({ error: String((e as Error)?.message || e) }));
    return true;
  }
  if (msg?.type === 'retryGaveUp') {
    if (retryingGaveUp) { sendResponse({ busy: true }); return; }
    retryingGaveUp = true;
    retryGaveUp()
      .catch((e: unknown) => console.warn(e))
      .finally(() => { retryingGaveUp = false; sendResponse({}); });
    return true;
  }
  if (msg?.type === 'status') {
    getStatus().then(sendResponse);
    return true;
  }
  // 済みの記録の読み込み（拡張機能の中の読み込みの画面から）。Gofile のページの content script などからは受け付けない
  if (msg?.type === 'importDone' && sender.url?.startsWith(browser.runtime.getURL('/'))) {
    importDone(msg.done).then(sendResponse, (e: unknown) => sendResponse({ error: String((e as Error)?.message || e) }));
    return true;
  }
  return undefined;
}

// 期限切れ履歴の削除：1時間ごと、ブラウザ起動時、保存期間を変えた時
const PRUNE_ALARM = 'pruneLog';

// 自動の重複整理。ブラウザ起動時の復元などで URL の変化が一度にたくさん届くので、
// DEDUPE_DELAY の間に届いた contentId をまとめて、全タブの取得を 1 回で済ませる
const DEDUPE_DELAY = 200;
const pendingDedupe = new Set<string>();
let dedupeTimer: ReturnType<typeof setTimeout> | undefined;

// ---- アイコンのバッジ ----
// 手を付けたほうがいいタブの数（閉じられる重複・再試行を中止・パスワード待ち）。0 なら出さない。
// アイコンのツールチップには、その内訳を出す（数だけでは何の数かわからないので）。
// タブの変化は一度にたくさん届くので、BADGE_DELAY の間はまとめて 1 回だけ数える
const BADGE_DELAY = 200;
const APP_NAME = 'Gofile Tab Cleaner';
let badgeTimer: ReturnType<typeof setTimeout> | undefined;
function updateBadgeSoon(): void {
  clearTimeout(badgeTimer);
  badgeTimer = setTimeout(async () => {
    const st = await getTabStatus().catch(() => null);
    if (!st) return;
    const parts = [
      st.duplicates && `重複 ${st.duplicates}`,
      st.gaveUp && `再試行を中止 ${st.gaveUp}`,
      st.password && `パスワード待ち ${st.password}`,
    ].filter(Boolean);
    const n = st.duplicates + st.gaveUp + st.password;
    await browser.action.setBadgeText({ text: n ? String(n) : '' }).catch(() => {});
    await browser.action.setTitle({ title: parts.length ? `${APP_NAME}\n手を付けたほうがいいタブ：${parts.join('・')}` : APP_NAME })
      .catch(() => {});
  }, BADGE_DELAY);
}

// ---- イベントの登録（service worker が起きるたびに、同期で全部登録する）----
function main(): void {
  globalThis.handleMenuClick = handleMenuClick;

  browser.runtime.onMessage.addListener(onMessage);
  browser.contextMenus.onClicked.addListener((info, tab) => { handleMenuClick(info, tab).catch((e: unknown) => console.warn(e)); });

  const ensureAlarm = () => browser.alarms.create(PRUNE_ALARM, { periodInMinutes: 60 });
  browser.runtime.onInstalled.addListener(() => {
    ensureAlarm();
    enqueue(pruneLog);
    // 更新した時は前の版のメニューが残っているので、作り直して設定を入れ替える
    browser.contextMenus.removeAll(() => {
      browser.contextMenus.create({
        id: MENU_ID,
        title: 'Gofile のリンクをまとめて開く',
        contexts: ['page', 'selection', 'link'],
        // リンクの上で右クリックした時は、Gofile のリンクの時だけ出す（ほかのリンクでは開くものがない）。
        // 何もないところや選択範囲では、この指定は効かずに出る（*.gofile.io は gofile.io も含む）
        targetUrlPatterns: ['*://*.gofile.io/d/*'],
      }, () => void browser.runtime.lastError);
    });
  });
  browser.runtime.onStartup.addListener(() => { ensureAlarm(); enqueue(pruneLog); });
  browser.alarms.onAlarm.addListener((a) => { if (a.name === PRUNE_ALARM) enqueue(pruneLog); });
  browser.storage.onChanged.addListener((changes, area) => {
    if (area === 'sync' && changes.retentionDays) enqueue(pruneLog);
  });

  browser.action.setBadgeBackgroundColor({ color: '#8f5400' }).catch(() => {}); // ポップアップの注意の色（--warn）
  browser.tabs.onCreated.addListener(updateBadgeSoon);
  browser.tabs.onRemoved.addListener(updateBadgeSoon);
  browser.tabs.onUpdated.addListener((_tabId, changeInfo) => {
    // パスワード待ちの記録は、ここ（status: 'loading'）では消さない。消すのは content script の loaded・tooMany を受けた時
    if (changeInfo.url || changeInfo.pinned !== undefined || changeInfo.status) updateBadgeSoon();
  });
  browser.storage.onChanged.addListener((changes, area) => {
    if (area === 'session' && (changes.retry || changes.password)) updateBadgeSoon();
  });
  updateBadgeSoon();

  browser.tabs.onUpdated.addListener((_tabId, changeInfo) => {
    if (!changeInfo.url) return;
    const id = contentIdFromUrl(changeInfo.url);
    if (!id) return;
    pendingDedupe.add(id);
    clearTimeout(dedupeTimer);
    dedupeTimer = setTimeout(() => {
      const ids = new Set(pendingDedupe);
      pendingDedupe.clear();
      enqueue(async () => {
        const { autoDedupe, autoDone } = await getSettings();
        if (autoDedupe) await dedupe(ids);
        if (autoDone) await closeDone(ids);
      });
    }, DEDUPE_DELAY);
  });

  browser.tabs.onRemoved.addListener((tabId) => {
    enqueue(() => forgetRetry(tabId));
    enqueue(() => setPassword(tabId, null));
    enqueue(() => forgetAllowed(tabId));
  });
}
