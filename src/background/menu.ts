// ---- 右クリックメニュー「Gofile のリンクをまとめて開く」----
// リンクの上ならそのリンク 1 つ。それ以外は、選択範囲があればその中のリンクと文字、なければページ全体のリンクを拾う。
// ページの中を読むのは右クリックした時だけ（activeTab）。読めないページ（chrome:// など）では選択した文字だけを使う。
import { browser, type Browser } from 'wxt/browser';
import { openResultText, type OpenListResult } from '@/utils/tab-cleaner';
import { sleep, type Tab, type TabId } from './core';
import { getReopenState, openList } from './open';

const MENU_ID = 'openGofileLinks';

// 入れた時・更新した時に作る。更新した時は前の版のメニューが残っているので、作り直して設定を入れ替える
export function createMenu(): void {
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
}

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
      if (getReopenState()) continue;
      const r = await openList(text, { bareIds: false });
      if (!('busy' in r)) return r; // 履歴の「すべて開く」などが先に始まっていたら、また待つ
    }
    return undefined;
  };
  const next = menuChain.then(run, run);
  menuChain = next.catch(() => {});
  return next;
}

export async function handleMenuClick(info: Browser.contextMenus.OnClickData, tab?: Tab): Promise<OpenListResult | undefined> {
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
