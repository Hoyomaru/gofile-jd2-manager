// ダウンロード済み（gofile-jd2 で JD2 へ送り、JD2 で落とし終えたコンテンツ）の記録と、済みのタブを閉じる処理。
// storage.local の done に { contentId: 済みにした時刻 } で覚える。期限なし、DONE_MAX を超えたら古いものから消す。
// JD2 につながる時は、送ったものをいったん jdPending（JD2 待ち）に置き、JD2 で落とし終えたのを見届けてから done に移す。
import { browser } from 'wxt/browser';
import { contentIdFromUrl } from '@/utils/gofile';
import { capDone, isDone, mergeDone, parseDoneExport } from '@/utils/tab-cleaner';
import { checkJdUrl, decidePending, linksByContent, type PendingRecord } from '@/utils/jd2';
import { getSettings, tabUrl, withLog, type Tab, type TabId } from './core';
import { getDone, getPending } from './log';
import { closeTab } from './close';
import { pingJd, queryAll } from './jd2';

// JD2 待ちの見張り：1 分ごと。待ちがなくなったら止める
export const JD_WATCH_ALARM = 'jdWatch';

// 設定の JD2 の接続先（空・形が違う時は null = 見届けない）
async function jdBase(): Promise<string | null> {
  const { jdApiUrl } = await getSettings();
  const c = checkJdUrl(jdApiUrl);
  return c.ok && c.url ? c.url : null;
}

// gofile-jd2 から「JD2 へ送れた」と届いた時。
// JD2 につながれば JD2 待ちにして見張りを始め、つながらなければ（見届けない設定でも）今すぐ済みにする。
// #file= 付き（フォルダの一部のファイルだけ送った）は覚えない。フォルダ全体を済みにすると、
// 残りのファイルを取りに戻れなくなるため。
export async function markDone(urls: string[], senderTabId: TabId | undefined): Promise<void> {
  const ids = urls
    .filter((u) => !/#file=/i.test(u))
    .map(contentIdFromUrl)
    .filter((id): id is string => !!id);
  if (!ids.length) return;
  // 送ったタブ自身は閉じない（そのまま残りの操作を続けられるように）
  // （送ってすぐ閉じたタブは覚えない）
  if (senderTabId != null && (await browser.tabs.get(senderTabId).catch(() => null))) await allowDone(senderTabId);
  const base = await jdBase();
  const watch =
    !!base &&
    (await pingJd(base).then(
      () => true,
      () => false,
    ));
  await withLog(async () => {
    const now = Date.now();
    if (!watch) {
      const done = await getDone();
      for (const id of ids) done[id] = now;
      await browser.storage.local.set({ done: capDone(done) });
      return;
    }
    const pending = await getPending();
    // もう待っているものは、最初に送った時から数える
    for (const id of ids) pending[id] ??= { sentAt: now, links: {} };
    await browser.storage.local.set({ jdPending: pending });
  });
  if (watch) {
    await browser.alarms.create(JD_WATCH_ALARM, { periodInMinutes: 1 });
    void watchPending();
  }
}

// 起きた時（ブラウザの起動・拡張機能の更新）に、JD2 待ちが残っていれば見張りを続ける
export async function resumeWatch(): Promise<void> {
  if (Object.keys(await getPending()).length) await browser.alarms.create(JD_WATCH_ALARM, { periodInMinutes: 1 });
}

// JD2 待ちを、JD2 の一覧で見て進める（1 分ごとと、送った直後）。重ねて動かさない
let watching = false;
export async function watchPending(): Promise<void> {
  if (watching) return;
  watching = true;
  try {
    if (!Object.keys(await getPending()).length) {
      await browser.alarms.clear(JD_WATCH_ALARM);
      return;
    }
    const base = await jdBase();
    // 見届けない設定に変えた時は、待っていたものを今の動き（送れたら済み）と同じく済みにする
    const lists = base ? await queryAll(base).catch(() => null) : null;
    if (base && !lists) return; // JD2 につながらない回は何もしない（次の回にまた見る）
    const left = await withLog(async () => {
      const pending = await getPending();
      const done = await getDone();
      const now = Date.now();
      const next: PendingRecord = {};
      const downloads = linksByContent(lists?.downloads ?? []);
      const grabbed = linksByContent(lists?.grabbed ?? []);
      let changedDone = false;
      for (const [id, entry] of Object.entries(pending)) {
        const r = lists
          ? decidePending(entry, downloads.get(id) ?? [], grabbed.get(id)?.length ?? 0, now)
          : { verdict: 'done' as const, next: entry };
        if (r.verdict === 'done') {
          done[id] = now;
          changedDone = true;
        } else if (r.verdict === 'wait') next[id] = r.next;
      }
      if (changedDone) await browser.storage.local.set({ done: capDone(done) });
      if (Object.keys(next).length) await browser.storage.local.set({ jdPending: next });
      else await browser.storage.local.remove('jdPending');
      return Object.keys(next).length;
    });
    if (!left) await browser.alarms.clear(JD_WATCH_ALARM);
  } finally {
    watching = false;
  }
}

// 設定の画面の「つながるか確かめる」
export async function checkJd(url: string): Promise<{ version: number } | { error: string }> {
  const c = checkJdUrl(url);
  if (!c.ok) return { error: c.error };
  if (!c.url) return { error: '接続先が空です（空のままなら、JD2 で落とし終えるのを待たずに済みにします）' };
  return pingJd(c.url).then(
    (version) => ({ version }),
    () => ({
      error: 'つながりません。JD2 が動いているか、JD2 の詳細設定の「Deprecated Api」がオンか、接続先を確かめてください',
    }),
  );
}

// 書き出したファイルから読み込んだ済みの記録を合わせる（設定の画面から）。
// 中身はここでも確かめる（ページを通さずに届いた形でも、壊れた記録を入れないように）
export const importDone = (data: unknown) =>
  withLog(async () => {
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
export async function allowDone(tabId: TabId): Promise<void> {
  await loadAllowed();
  allowedTabs.add(tabId);
  await browser.storage.session.set({ allowDone: [...allowedTabs] });
}
export async function forgetAllowed(tabId: TabId): Promise<void> {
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
  const res = await browser.scripting
    .executeScript({
      target: { tabId: tab.id! },
      injectImmediately: true,
      func: () => {
        // Navigation API（Chrome 123 以降）は、戻るでキャッシュから出したページも数える
        const a = (globalThis as { navigation?: { activation?: { navigationType?: string } } }).navigation?.activation
          ?.navigationType;
        if (a) return a === 'traverse';
        return (
          (performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined)?.type === 'back_forward'
        );
      },
    })
    .catch(() => null);
  return res?.[0]?.result === true;
}

// 済みのコンテンツのタブを閉じる。ピン留め・残すタブ・履歴をたどって開いたタブは閉じない。
// onlyIds を渡すとその contentId だけ。
export async function closeDone(onlyIds: Set<string> | null = null): Promise<number> {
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
