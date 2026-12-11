// ---- 右クリックメニュー「Gofile のリンクをまとめて開く」と、Gofile のページの「JD2 へ送る」----
// リンクの上ならそのリンク 1 つ。それ以外は、選択範囲があればその中のリンクと文字、なければページ全体のリンクを拾う。
// ページの中を読むのは右クリックした時だけ（activeTab）。読めないページ（chrome:// など）では選択した文字だけを使う。
import { browser, type Browser } from 'wxt/browser';
import { openResultText, type OpenListResult } from '@/utils/tab-cleaner';
import type { Tab, TabId } from './core';
import { openList } from './open';

const MENU_ID = 'openGofileLinks';

// 入れた時・更新した時に作る。更新した時は前の版のメニューが残っているので、作り直して設定を入れ替える
export function createMenu(): void {
  browser.contextMenus.removeAll(() => {
    browser.contextMenus.create(
      {
        id: MENU_ID,
        title: 'Gofile のリンクをまとめて開く',
        contexts: ['page', 'selection', 'link'],
        // リンクの上で右クリックした時は、Gofile のリンクの時だけ出す（ほかのリンクでは開くものがない）。
        // 何もないところや選択範囲では、この指定は効かずに出る（*.gofile.io は gofile.io も含む）
        targetUrlPatterns: ['*://*.gofile.io/d/*'],
      },
      () => void browser.runtime.lastError,
    );
    // Gofile のページだけに出す「JD2 へ送る」の入口。ページのツールバーが出ない時（Gofile の仕様が変わった時など）にも使える
    browser.contextMenus.create(
      { id: JD2_MENU, title: 'JD2 へ送る', contexts: ['page', 'selection', 'link'], documentUrlPatterns: GOFILE_PAGES },
      () => void browser.runtime.lastError,
    );
    for (const [id, title] of JD2_ITEMS) {
      browser.contextMenus.create(
        { id, parentId: JD2_MENU, title, contexts: ['page', 'selection', 'link'], documentUrlPatterns: GOFILE_PAGES },
        () => void browser.runtime.lastError,
      );
    }
  });
}

const JD2_MENU = 'jd2';
const GOFILE_PAGES = ['https://gofile.io/*', 'https://www.gofile.io/*'];
// id は「jd2:」＋ページの中の画面に開かせるもの（src/utils/cnl.ts の PageCommand）。jd2:options だけは設定の画面を開く
const JD2_ITEMS: [string, string][] = [
  ['jd2:urls', 'URL を指定して JD2 へ送る…'],
  ['jd2:unsent', '未送信の URL…'],
  ['jd2:history', '送信履歴…'],
  ['jd2:diagnose', '自己診断（Gofile の部品と JD2 への接続を確かめる）'],
  ['jd2:options', '送る設定…'],
];

// 「JD2 へ送る」の項目を選んだ時。ページの中の画面（ブリッジ経由）に開かせる
function handleJd2Menu(itemId: string, tab?: Tab): void {
  const cmd = itemId.slice('jd2:'.length);
  if (cmd === 'options') {
    browser.runtime.openOptionsPage().catch(() => {});
    return;
  }
  if (tab?.id == null) return;
  browser.tabs.sendMessage(tab.id, { type: 'cnlMenu', cmd }, { frameId: 0 }).catch(() => {
    // ブリッジがいない（拡張機能を入れる前から開いていたタブなど）
    showToast(tab.id!, 'このタブでは使えません。ページを再読み込みしてから、もう一度選んでください');
  });
}

// ページの中で動く（executeScript の func。外の変数を使わない）。
// 選択範囲（なければページ全体）のリンク先と、選択した文字を 1 行ずつ返す
function collectLinks(): string {
  const sel = getSelection();
  const lines: string[] = [];
  if (sel?.rangeCount && !sel.isCollapsed) {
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

export async function handleMenuClick(info: Browser.contextMenus.OnClickData, tab?: Tab): Promise<OpenListResult | undefined> {
  if (typeof info.menuItemId === 'string' && info.menuItemId.startsWith('jd2:')) {
    handleJd2Menu(info.menuItemId, tab);
    return undefined;
  }
  if (info.menuItemId !== MENU_ID) return undefined;
  let text = info.linkUrl || '';
  if (!text && tab?.id != null) {
    const res = await browser.scripting
      .executeScript({ target: { tabId: tab.id, frameIds: [info.frameId ?? 0] }, func: collectLinks })
      .catch(() => null);
    text = res?.[0]?.result || '';
  }
  if (!text) text = info.selectionText || '';
  if (!text) {
    if (tab?.id != null) showToast(tab.id, NO_LINKS);
    return undefined;
  }
  // 待ち行列に入れる（開いている途中でも、頼んだ順に後ろへ足す）。
  // 拾うのは文章なので、ID だけの行は受け付けない（「Mirror1」のような語を開かないように）
  const r = await openList(text, { bareIds: false });
  // 右クリックには結果を返す先がないので、右クリックしたページに出す（読めないページでは出さない）。
  // 拾うのはページのリンクと文字なので、Gofile 以外のリンクなどを「読み取れなかった行」としては数えない
  if (r && tab?.id != null) {
    showToast(
      tab.id,
      !('queued' in r) ? openResultText(r) : !r.queued && !hasSkipped(r) ? NO_LINKS : openResultText({ ...r, unreadable: 0 }),
    );
  }
  return r;
}

const NO_LINKS = 'Gofile のリンクは見つかりませんでした';
const hasSkipped = (r: { skipped: object }) => Object.values(r.skipped).some(Boolean);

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
    'max-width:360px',
    'padding:10px 14px',
    'border-radius:8px',
    'font:13px/1.5 system-ui,sans-serif',
    'color:#fff',
    'background:#1d2228',
    'box-shadow:0 2px 10px rgba(0,0,0,.3)',
  ].join(';');
  root.append(box);
  document.documentElement.append(host);
  setTimeout(() => host.remove(), 6000);
}

declare global {
  // 確認用（service worker から直接呼べるように。E2E テストでも使う）
  // biome-ignore lint/suspicious/noRedeclare: globalThis の型の宣言で、上の export とは別のもの（background.ts で globalThis に入れる）
  var handleMenuClick: (info: Browser.contextMenus.OnClickData, tab?: Tab) => Promise<OpenListResult | undefined>;
}
