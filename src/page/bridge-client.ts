// ページの中の画面（MAIN world）から、ブリッジ（jd2-bridge.content.ts、ISOLATED world）を通して background に頼む。
// MessageChannel の口を document_start で渡し、以後のやりとりはその口だけで行う（ページのスクリプトからは見えない）。
// ページのスクリプトがあとから MessagePort などを書き換えても届く中身を読まれないよう、使う関数は最初に取っておく。
import { BRIDGE_HELLO, type Notice, type PageCommand, type PageRequest, type PageState } from '@/utils/cnl';
import { DEFAULTS } from '@/utils/tab-cleaner';

const apply = Reflect.apply;
const portPost = MessagePort.prototype.postMessage;
const eventData = Object.getOwnPropertyDescriptor(MessageEvent.prototype, 'data')!.get!;

const NO_BRIDGE = '拡張機能につながりません。拡張機能を入れ直した・更新したあとなら、このページを再読み込みしてください';
// 送る（JD2 の許可ダイアログ待ちで 60 秒かかることがある）より長く待つ
const REPLY_TIMEOUT = 90_000;

let port: MessagePort | null = null;
let nextId = 1;
const waiting = new Map<number, (reply: unknown) => void>();

// 届いた記録と設定。最初の state が届くまでは既定の設定と空の記録
let state: PageState = {
  settings: {
    cnlUrl: DEFAULTS.cnlUrl,
    cnlAutoStart: DEFAULTS.cnlAutoStart,
    cnlCloseTab: DEFAULTS.cnlCloseTab,
    cnlDirs: DEFAULTS.cnlDirs,
    cnlAutoResend: DEFAULTS.cnlAutoResend,
    cnlWarnDup: DEFAULTS.cnlWarnDup,
  },
  history: [],
  unsent: [],
  passwords: {},
};
let gotState = false;

const handlers = {
  state: [] as (() => void)[],
  notice: [] as ((n: Notice) => void)[],
  menu: [] as ((cmd: PageCommand) => void)[],
};

export const getState = (): PageState => state;
// ブリッジから最初の記録が届いたか（自己診断で見る）
export const isConnected = (): boolean => gotState;
export const onState = (fn: () => void) => handlers.state.push(fn);
export const onNotice = (fn: (n: Notice) => void) => handlers.notice.push(fn);
export const onMenu = (fn: (cmd: PageCommand) => void) => handlers.menu.push(fn);

// 頼んだ結果を待たずに、こちらの記録だけ先に変える（パスワードを入れた直後に送る時など）
export function patchState(patch: Partial<PageState>): void {
  state = { ...state, ...patch };
}

function onPortMessage(e: MessageEvent): void {
  const data = apply(eventData, e, []) as { id?: number; reply?: unknown; type?: string; [k: string]: any } | null;
  if (!data) return;
  if (typeof data.id === 'number') {
    waiting.get(data.id)?.(data.reply);
    waiting.delete(data.id);
    return;
  }
  if (data.type === 'state' && data.state) {
    state = data.state as PageState;
    gotState = true;
    for (const fn of handlers.state) fn();
  } else if (data.type === 'notice' && typeof data.message === 'string') {
    for (const fn of handlers.notice) fn({ message: data.message, level: data.level ?? '' });
  } else if (data.type === 'menu' && typeof data.cmd === 'string') {
    for (const fn of handlers.menu) fn(data.cmd as PageCommand);
  }
}

// document_start で 1 回だけ呼ぶ（ページのスクリプトより先に口を渡す）
export function connectBridge(): void {
  if (port) return;
  const ch = new MessageChannel();
  port = ch.port1;
  port.onmessage = onPortMessage;
  window.postMessage({ source: BRIDGE_HELLO }, location.origin, [ch.port2]);
}

// background に頼む。つながらない・応答が無い時は { error }
// ブリッジが口を受け取ると、まず記録を渡してくる。それが来ないうちはつながっていない（少しだけ待つ）
async function waitConnected(ms = 3_000): Promise<boolean> {
  for (let t = 0; !gotState && t < ms; t += 100) await new Promise((r) => setTimeout(r, 100));
  return gotState;
}

export async function request<T = unknown>(
  type: PageRequest,
  payload: Record<string, unknown> = {},
): Promise<T | { error: string }> {
  if (!port || !(await waitConnected())) return { error: NO_BRIDGE };
  const id = nextId++;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      waiting.delete(id);
      resolve({ error: NO_BRIDGE });
    }, REPLY_TIMEOUT);
    waiting.set(id, (reply) => {
      clearTimeout(timer);
      resolve((reply ?? {}) as T);
    });
    apply(portPost, port, [{ ...payload, id, type }]);
  });
}
