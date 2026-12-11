// Gofile のページで、ページの中の画面（jd2-page.content.ts、MAIN world）と background の間をつなぐ（ISOLATED world）。
// - ページの中の画面が渡してくる MessageChannel の口を、最初の 1 通だけ受け取る（ページのスクリプトには渡さない）
// - 頼み（送る・送り直すなど。src/utils/cnl.ts の PAGE_REQUESTS だけ）を background に送り、応答を返す
// - 記録と設定（送信履歴・未送信・パスワード・送る設定）を storage から読んで渡し、変わるたびに渡し直す
// - background からの知らせ（自動の送り直しの結果・右クリックメニュー）を渡す
// storage には書かない（書くのは background の send.ts だけ）。
import { browser } from 'wxt/browser';
import { defineContentScript } from 'wxt/utils/define-content-script';
import { BRIDGE_HELLO, BRIDGE_MARK, PAGE_REQUESTS, type PageState, validHistory, validPasswords, validUnsent } from '@/utils/cnl';
import { DEFAULTS, type Settings } from '@/utils/tab-cleaner';

export default defineContentScript({
  matches: ['https://gofile.io/*', 'https://www.gofile.io/*'],
  runAt: 'document_start',
  main,
});

const LOCAL_KEYS = ['sendHistory', 'unsent', 'pagePasswords'];
const SYNC_KEYS = ['cnlUrl', 'cnlAutoStart', 'cnlCloseTab', 'cnlDirs', 'cnlAutoResend', 'cnlWarnDup'] as const;
const NO_REPLY = '拡張機能につながりません。拡張機能を再読み込みしたあとなら、このページも再読み込みしてください';

function main(): void {
  document.documentElement.dataset[BRIDGE_MARK] = '1';
  let port: MessagePort | null = null;

  // ページのスクリプトより先に（document_start で）登録するので、渡された口はページのスクリプトに届く前に止められる
  window.addEventListener(
    'message',
    (e: MessageEvent) => {
      if (port || e.source !== window || e.origin !== location.origin) return;
      if (e.data?.source !== BRIDGE_HELLO || !e.ports[0]) return;
      e.stopImmediatePropagation();
      port = e.ports[0];
      port.onmessage = (m: MessageEvent) => void onRequest(m.data);
      void pushState();
    },
    true,
  );

  const post = (msg: unknown) => port?.postMessage(msg);

  async function onRequest(data: unknown): Promise<void> {
    const { id, type, ...payload } = (data ?? {}) as { id?: unknown; type?: unknown; [k: string]: unknown };
    if (typeof id !== 'number' || !PAGE_REQUESTS.includes(type as (typeof PAGE_REQUESTS)[number])) return;
    const reply = await browser.runtime.sendMessage({ ...payload, type }).catch(() => ({ error: NO_REPLY }));
    post({ id, reply });
  }

  async function readState(): Promise<PageState> {
    const [local, sync] = await Promise.all([
      browser.storage.local.get(LOCAL_KEYS) as Promise<Record<string, unknown>>,
      browser.storage.sync.get(Object.fromEntries(SYNC_KEYS.map((k) => [k, DEFAULTS[k]]))) as Promise<Partial<Settings>>,
    ]);
    const settings = Object.fromEntries(SYNC_KEYS.map((k) => [k, sync[k] ?? DEFAULTS[k]])) as unknown as PageState['settings'];
    return {
      settings,
      history: validHistory(local.sendHistory),
      unsent: validUnsent(local.unsent).list,
      passwords: validPasswords(local.pagePasswords),
    };
  }

  // 変わった時にまとめて 1 回だけ渡す
  let pushing = false;
  async function pushState(): Promise<void> {
    if (!port || pushing) return;
    pushing = true;
    await Promise.resolve();
    pushing = false;
    const state = await readState().catch(() => null);
    if (state) post({ type: 'state', state });
  }

  browser.storage.onChanged.addListener((changes, area) => {
    const keys: readonly string[] = area === 'local' ? LOCAL_KEYS : area === 'sync' ? SYNC_KEYS : [];
    if (Object.keys(changes).some((k) => keys.includes(k))) void pushState();
  });

  // 右クリックメニューは、ページの中の画面につながっている時だけ応える（応えないと background がそのページに断りを出す）
  browser.runtime.onMessage.addListener((msg: { type?: unknown; [k: string]: unknown }, _sender, sendResponse) => {
    if (msg?.type === 'cnlNotice') post({ type: 'notice', message: msg.message, level: msg.level });
    if (msg?.type === 'cnlMenu' && port) {
      post({ type: 'menu', cmd: msg.cmd });
      sendResponse({});
    }
    return undefined;
  });
}
