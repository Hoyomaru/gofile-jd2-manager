// background（src/entrypoints/background.ts と src/background/）を Node で動かすための chrome API の作り物。
// background が使う分だけを用意する。storage はメモリに置き、読み書きは本物と同じく非同期にする。
// tabs は配列で持ち、remove・create などはその配列を書き換える。
// background は wxt/browser の browser（= globalThis.chrome）を使うので、読み込む前に globalThis.chrome に置く。

export const tick = () => new Promise<void>((r) => setImmediate(r));
const clone = <T>(v: T): T => (v === undefined ? v : structuredClone(v));

type Listener = (...args: any[]) => unknown;
export interface FakeEvent {
  listeners: Listener[];
  addListener: (fn: Listener) => void;
  emit: (...args: unknown[]) => unknown[];
}

function event(): FakeEvent {
  const listeners: Listener[] = [];
  return {
    listeners,
    addListener: (fn) => {
      listeners.push(fn);
    },
    emit: (...args) => listeners.map((fn) => fn(...args)),
  };
}

type Keys = string | string[] | Record<string, unknown> | null | undefined;

function storageArea(name: string, onChanged: FakeEvent) {
  const data: Record<string, unknown> = {};
  // hooks.beforeGet(keys): get の結果を返す前に待たせたい時に使う（競合を再現するため）
  const hooks: { beforeGet: ((keys: Keys) => Promise<void>) | null } = { beforeGet: null };
  const area = {
    data,
    hooks,
    async get(keys?: Keys) {
      await tick();
      if (hooks.beforeGet) await hooks.beforeGet(keys);
      if (keys == null) return clone(data);
      const list = typeof keys === 'string' ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys);
      const out: Record<string, unknown> = typeof keys === 'object' && !Array.isArray(keys) ? { ...keys } : {};
      for (const k of list) if (k in data) out[k] = clone(data[k]);
      return out;
    },
    async set(items: Record<string, unknown>) {
      await tick();
      const changes: Record<string, { oldValue?: unknown; newValue?: unknown }> = {};
      for (const [k, v] of Object.entries(items)) {
        changes[k] = { oldValue: data[k], newValue: clone(v) };
        data[k] = clone(v);
      }
      onChanged.emit(changes, name);
    },
    async remove(keys: string | string[]) {
      await tick();
      const changes: Record<string, { oldValue?: unknown }> = {};
      for (const k of typeof keys === 'string' ? [keys] : keys) {
        if (!(k in data)) continue;
        changes[k] = { oldValue: data[k] };
        delete data[k];
      }
      onChanged.emit(changes, name);
    },
    clear() {
      for (const k of Object.keys(data)) delete data[k];
      hooks.beforeGet = null;
    },
  };
  return area;
}

export interface FakeTab {
  id: number;
  windowId: number;
  url: string;
  pendingUrl?: string;
  title?: string;
  active: boolean;
  pinned: boolean;
  status: string;
  discarded?: boolean;
}

export function createFakeChrome() {
  const onChanged = event();
  const state = {
    tabs: [] as FakeTab[],
    nextTabId: 100,
    // scripting.executeScript の結果を差し替える（既定は「新しく開いたタブ」＝ false）
    executeScript: async (..._args: unknown[]): Promise<{ result: unknown }[]> => [{ result: false }],
    // tabs.sendMessage で送ったもの（自動の送り直しの知らせなど）と、その応答の差し替え（既定は受け取る相手がいない）
    tabMessages: [] as { tabId: number; msg: any }[],
    tabMessage: async (_id: number, _msg: unknown): Promise<unknown> => {
      throw new Error('Could not establish connection. Receiving end does not exist.');
    },
    // permissions.request・contains で許可されている origin の形
    grantedOrigins: new Set<string>(),
    optionsOpened: 0,
  };
  const findTab = (id: number) => state.tabs.find((t) => t.id === id);

  const tabs = {
    onCreated: event(),
    onRemoved: event(),
    onUpdated: event(),
    async query() {
      await tick();
      return state.tabs.map(clone);
    },
    async get(id: number) {
      await tick();
      const t = findTab(id);
      if (!t) throw new Error(`No tab with id: ${id}`);
      return clone(t);
    },
    async remove(id: number) {
      await tick();
      const i = state.tabs.findIndex((t) => t.id === id);
      if (i < 0) throw new Error(`No tab with id: ${id}`);
      state.tabs.splice(i, 1);
      tabs.onRemoved.emit(id, {});
    },
    async create({ url, active = true }: { url: string; active?: boolean }) {
      await tick();
      const t: FakeTab = {
        id: state.nextTabId++,
        windowId: 1,
        url: '',
        pendingUrl: url,
        active,
        pinned: false,
        status: 'loading',
      };
      state.tabs.push(t);
      tabs.onCreated.emit(clone(t));
      return clone(t);
    },
    async update(id: number, props: Partial<FakeTab>) {
      await tick();
      const t = findTab(id);
      if (!t) throw new Error(`No tab with id: ${id}`);
      Object.assign(t, props);
      return clone(t);
    },
    async reload() {
      await tick();
    },
    // タブ（の content script）へのメッセージ。届いたものを残し、state.tabMessage の結果を返す
    async sendMessage(id: number, msg: unknown) {
      await tick();
      state.tabMessages.push({ tabId: id, msg: clone(msg) });
      return state.tabMessage(id, msg);
    },
    async discard() {
      await tick();
    },
  };

  const chrome = {
    _state: state,
    storage: {
      onChanged,
      sync: storageArea('sync', onChanged),
      local: storageArea('local', onChanged),
      session: storageArea('session', onChanged),
    },
    runtime: {
      id: 'test-extension-id',
      getURL: (p: string) => `chrome-extension://test-extension-id/${p.replace(/^\//, '')}`,
      onMessage: event(),
      onInstalled: event(),
      onStartup: event(),
      lastError: undefined,
      async sendMessage(): Promise<never> {
        throw new Error('Receiving end does not exist.');
      },
      async openOptionsPage() {
        await tick();
        state.optionsOpened++;
      },
    },
    permissions: {
      async contains({ origins = [] }: { origins?: string[] }) {
        await tick();
        return origins.every((o) => state.grantedOrigins.has(o));
      },
    },
    tabs,
    windows: {
      async getLastFocused() {
        return { id: 1 };
      },
      async update(id: number) {
        return { id };
      },
    },
    scripting: { executeScript: (...args: unknown[]) => state.executeScript(...args) },
    alarms: {
      // 今あるアラームの名前
      names: new Set<string>(),
      create(name: string) {
        chrome.alarms.names.add(name);
      },
      async get(name: string) {
        return chrome.alarms.names.has(name) ? { name } : undefined;
      },
      async clear(name: string) {
        return chrome.alarms.names.delete(name);
      },
      onAlarm: event(),
    },
    declarativeNetRequest: {
      // 入れた session rule
      sessionRules: [] as { id: number }[],
      RuleActionType: { MODIFY_HEADERS: 'modifyHeaders' },
      HeaderOperation: { REMOVE: 'remove' },
      ResourceType: { XMLHTTPREQUEST: 'xmlhttprequest', OTHER: 'other' },
      async updateSessionRules({ removeRuleIds = [], addRules = [] }: { removeRuleIds?: number[]; addRules?: { id: number }[] }) {
        await tick();
        const dnr = chrome.declarativeNetRequest;
        dnr.sessionRules = [...dnr.sessionRules.filter((r) => !removeRuleIds.includes(r.id)), ...clone(addRules)];
      },
    },
    contextMenus: {
      onClicked: event(),
      removeAll: (cb?: () => void) => cb?.(),
      create: (_: unknown, cb?: () => void) => cb?.(),
    },
    action: {
      // 最後に設定したバッジの文字とツールチップ
      badge: { text: '', title: '' },
      setBadgeBackgroundColor: async () => {},
      async setBadgeText({ text }: { text: string }) {
        chrome.action.badge.text = text;
      },
      async setTitle({ title }: { title: string }) {
        chrome.action.badge.title = title;
      },
    },
  };
  return chrome;
}

export type FakeChrome = ReturnType<typeof createFakeChrome>;

// JD2 のローカル API と Click'n'Load の作り物（globalThis.fetch に置く）。online が false なら、つながらない（fetch が失敗する）。
// downloads・grabbed はダウンロード一覧・リンクグラバーの中身。calls は呼ばれたパス
export function createFakeJd() {
  const jd = {
    online: false,
    version: 48637,
    downloads: [] as Record<string, unknown>[],
    grabbed: [] as Record<string, unknown>[],
    calls: [] as string[],
    // Click'n'Load（/flashgot）に届いた本文と、その応答（status・本文）。cnlOnline が false なら Click'n'Load だけつながらない
    flashgot: [] as URLSearchParams[],
    flashgotReply: { status: 200, text: 'success\n' },
    cnlOnline: true,
    // false ならローカル API（Deprecated Api）だけつながらない
    apiOnline: true,
    // /flashgot の応答を遅らせる（送っている途中を作る）。resolve するまで返さない
    flashgotGate: null as Promise<void> | null,
    reset() {
      jd.online = false;
      jd.downloads = [];
      jd.grabbed = [];
      jd.calls = [];
      jd.flashgot = [];
      jd.flashgotReply = { status: 200, text: 'success\n' };
      jd.cnlOnline = true;
      jd.apiOnline = true;
      jd.flashgotGate = null;
    },
    async fetch(input: string | URL, init?: RequestInit): Promise<Response> {
      await tick();
      const url = new URL(String(input));
      jd.calls.push(url.pathname.slice(1));
      const cnl = /^\/(jdcheck\.js|flashgot)$/.test(url.pathname);
      if (!jd.online || (cnl ? !jd.cnlOnline : !jd.apiOnline)) throw new TypeError('Failed to fetch');
      if (url.pathname === '/jdcheck.js') return new Response("jdownloader=true;\nvar version='48637';\n");
      if (url.pathname === '/flashgot') {
        jd.flashgot.push(new URLSearchParams(String(init?.body ?? '')));
        if (jd.flashgotGate) await jd.flashgotGate;
        return new Response(jd.flashgotReply.text, { status: jd.flashgotReply.status });
      }
      const data =
        url.pathname === '/jd/version'
          ? jd.version
          : url.pathname === '/downloadsV2/queryLinks'
            ? jd.downloads
            : url.pathname === '/linkgrabberv2/queryLinks'
              ? jd.grabbed
              : undefined;
      if (data === undefined) return new Response(JSON.stringify({ type: 'API_COMMAND_NOT_FOUND' }), { status: 404 });
      return new Response(JSON.stringify({ data: clone(data) }));
    },
  };
  return jd;
}

// runtime.onMessage にメッセージを送り、sendResponse で返った値を受け取る。
// 応答しない（同期で return した）メッセージは undefined、timeout までに応答がなければ失敗にする。
// 送り主を渡さなければ、ポップアップから送ったことにする
export const POPUP_SENDER = { url: 'chrome-extension://test-extension-id/popup.html' };
export function sendMessage(
  chrome: FakeChrome,
  msg: Record<string, unknown>,
  sender: Record<string, unknown> = POPUP_SENDER,
  { timeout = 2000 } = {},
): Promise<any> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`応答がありません: ${JSON.stringify(msg)}`)), timeout);
    const done = (v: unknown) => {
      clearTimeout(timer);
      resolve(v);
    };
    const keepOpen = chrome.runtime.onMessage.listeners.map((fn) => fn(msg, sender, done)).some((r) => r === true);
    if (!keepOpen) done(undefined);
  });
}
