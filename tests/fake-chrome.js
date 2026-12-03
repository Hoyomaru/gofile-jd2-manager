// background.js を Node で動かすための chrome API の作り物。
// background.js が使う分だけを用意する。storage はメモリに置き、読み書きは本物と同じく非同期にする。
// tabs は配列で持ち、remove・create などはその配列を書き換える。
'use strict';

const tick = () => new Promise((r) => setImmediate(r));
const clone = (v) => (v === undefined ? undefined : structuredClone(v));

function event() {
  const listeners = [];
  return {
    listeners,
    addListener: (fn) => listeners.push(fn),
    emit: (...args) => listeners.map((fn) => fn(...args)),
  };
}

function storageArea(name, onChanged) {
  const data = {};
  // hooks.beforeGet(keys): get の結果を返す前に待たせたい時に使う（競合を再現するため）
  const hooks = { beforeGet: null };
  const area = {
    data,
    hooks,
    async get(keys) {
      await tick();
      if (hooks.beforeGet) await hooks.beforeGet(keys);
      if (keys == null) return clone(data);
      if (typeof keys === 'string') keys = [keys];
      const out = Array.isArray(keys) ? {} : { ...keys };
      for (const k of Array.isArray(keys) ? keys : Object.keys(keys)) if (k in data) out[k] = clone(data[k]);
      return out;
    },
    async set(items) {
      await tick();
      const changes = {};
      for (const [k, v] of Object.entries(items)) {
        changes[k] = { oldValue: data[k], newValue: clone(v) };
        data[k] = clone(v);
      }
      onChanged.emit(changes, name);
    },
    async remove(keys) {
      await tick();
      const changes = {};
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

function createFakeChrome() {
  const onChanged = event();
  const state = {
    tabs: [],
    nextTabId: 100,
    // scripting.executeScript の結果を差し替える（既定は「新しく開いたタブ」＝ false）
    executeScript: async () => [{ result: false }],
  };
  const findTab = (id) => state.tabs.find((t) => t.id === id);

  const tabs = {
    onCreated: event(),
    onRemoved: event(),
    onUpdated: event(),
    async query() { await tick(); return state.tabs.map(clone); },
    async get(id) {
      await tick();
      const t = findTab(id);
      if (!t) throw new Error(`No tab with id: ${id}`);
      return clone(t);
    },
    async remove(id) {
      await tick();
      const i = state.tabs.findIndex((t) => t.id === id);
      if (i < 0) throw new Error(`No tab with id: ${id}`);
      state.tabs.splice(i, 1);
      tabs.onRemoved.emit(id, {});
    },
    async create({ url, active = true }) {
      await tick();
      const t = { id: state.nextTabId++, windowId: 1, url: '', pendingUrl: url, active, pinned: false, status: 'loading' };
      state.tabs.push(t);
      tabs.onCreated.emit(clone(t));
      return clone(t);
    },
    async update(id, props) {
      await tick();
      const t = findTab(id);
      if (!t) throw new Error(`No tab with id: ${id}`);
      Object.assign(t, props);
      return clone(t);
    },
    async reload() { await tick(); },
    async discard() { await tick(); },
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
      onMessage: event(),
      onInstalled: event(),
      onStartup: event(),
      lastError: undefined,
      async sendMessage() { throw new Error('Receiving end does not exist.'); },
    },
    tabs,
    windows: {
      async getLastFocused() { return { id: 1 }; },
      async update(id) { return { id }; },
    },
    scripting: { executeScript: (...args) => state.executeScript(...args) },
    alarms: { create() {}, onAlarm: event() },
    contextMenus: { onClicked: event(), removeAll: (cb) => cb?.(), create: (_, cb) => cb?.() },
    action: { setBadgeBackgroundColor: async () => {}, setBadgeText: async () => {} },
  };
  return chrome;
}

// runtime.onMessage にメッセージを送り、sendResponse で返った値を受け取る。
// 応答しない（同期で return した）メッセージは undefined、timeout までに応答がなければ失敗にする
function sendMessage(chrome, msg, sender = {}, { timeout = 2000 } = {}) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`応答がありません: ${JSON.stringify(msg)}`)), timeout);
    const done = (v) => { clearTimeout(timer); resolve(v); };
    const keepOpen = chrome.runtime.onMessage.listeners.map((fn) => fn(msg, sender, done)).some((r) => r === true);
    if (!keepOpen) done(undefined);
  });
}

module.exports = { createFakeChrome, sendMessage, tick };
