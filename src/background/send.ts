// JD2 へ送る（Click'n'Load）。Gofile のページの中の画面（src/page/jd2-page.ts）から、ブリッジを通して頼まれる。
// 送信履歴（sendHistory）・未送信（unsent）・ページで入れたパスワード（pagePasswords）を storage.local に書くのはここだけ
// （どれも withSendStore の列に並べる）。決まりごとは src/utils/cnl.ts。
// 送れたら、送ったコンテンツを「ダウンロード済み」の見届けに回す（done.ts の markDone）。
import { browser } from 'wxt/browser';
import {
  addHistory,
  addPassword,
  cnlPermissionPattern,
  INVALID_CNL_URL,
  isLocalCnl,
  isSendableUrl,
  normalizeCnlUrl,
  type Notice,
  SEND_MAX,
  type SendOptions,
  type SendReply,
  type UnsentEntry,
  unsentUrlCount,
  validHistory,
  validPasswords,
  validUnsent,
} from '@/utils/cnl';
import { errorText, getSettings, serialQueue, tabUrl, type TabId } from './core';
import { CnlOffline, cnlAdd, cnlCheck } from './cnl';
import { markDone } from './done';

// 未送信の自動の送り直し：30 秒ごとに JD2 を確かめ、起動していれば送り直す。自動で送るものがなくなったら止める
export const CNL_RESEND_ALARM = 'cnlResend';
const RESEND_PERIOD_MIN = 0.5;
// 送れたあとに送ったタブを閉じるまでの間（ページの「送りました」の知らせを少し見せる）
const CLOSE_DELAY = 1_200;

// ---- 記録の読み書き（書くのはこのファイルだけ。どれも 1 本の列に並べる）----
const withSendStore: <T>(fn: () => Promise<T>) => Promise<T> = serialQueue();

const getHistory = async () =>
  validHistory(((await browser.storage.local.get('sendHistory')) as { sendHistory?: unknown }).sendHistory);
const getUnsent = async () => validUnsent(((await browser.storage.local.get('unsent')) as { unsent?: unknown }).unsent);

const recordHistory = (urls: string[], dir: string) =>
  withSendStore(async () => {
    await browser.storage.local.set({ sendHistory: addHistory(await getHistory(), urls, dir) });
  });

export const clearHistory = () => withSendStore(() => browser.storage.local.remove('sendHistory'));

// 未送信を読み、期限を過ぎたパスワードを消したら書き戻す
const loadUnsent = () =>
  withSendStore(async () => {
    const { list, expired } = await getUnsent();
    if (expired) await browser.storage.local.set({ unsent: list });
    return list;
  });

const updateUnsent = (fn: (list: UnsentEntry[]) => UnsentEntry[]) =>
  withSendStore(async () => {
    const next = fn((await getUnsent()).list);
    if (next.length) await browser.storage.local.set({ unsent: next });
    else await browser.storage.local.remove('unsent');
    return next;
  });

function addUnsent(urls: string[], opts: SendOptions, page: string) {
  const entry: UnsentEntry = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    at: Date.now(),
    urls,
    password: opts.password || '',
    dir: opts.dir || '',
    autoStart: !!opts.autoStart,
    page,
  };
  // 同じ送り方の同じ URL は重ねない
  const key = (e: UnsentEntry) => JSON.stringify([e.urls, e.password, e.dir, e.autoStart]);
  return updateUnsent((list) => (list.some((e) => key(e) === key(entry)) ? list : [...list, entry]));
}

// 未送信を 1 件だけ破棄する。破棄した URL の数を返す（見つからなければ 0）
export async function dropUnsent(id: unknown): Promise<number> {
  let n = 0;
  await updateUnsent((list) => {
    n = list.find((e) => e.id === id)?.urls.length ?? 0;
    return list.filter((e) => e.id !== id);
  });
  await scheduleResend();
  return n;
}

export async function clearUnsent(): Promise<number> {
  let n = 0;
  await updateUnsent((list) => {
    n = unsentUrlCount(list);
    return [];
  });
  await scheduleResend();
  return n;
}

export const rememberPassword = (ids: unknown, password: unknown) =>
  withSendStore(async () => {
    if (!Array.isArray(ids) || typeof password !== 'string' || !password) return;
    const all = validPasswords(((await browser.storage.local.get('pagePasswords')) as { pagePasswords?: unknown }).pagePasswords);
    await browser.storage.local.set({ pagePasswords: addPassword(all, ids, password) });
  });

// 覚えているパスワードを ID から引く（無ければ ''）。入れてすぐ送った時も、覚え終えてから読むよう同じ列に並べる
const storedPassword = (id: string) =>
  withSendStore(async () => {
    const all = validPasswords(((await browser.storage.local.get('pagePasswords')) as { pagePasswords?: unknown }).pagePasswords);
    return all[id]?.p ?? '';
  });

// ---- 接続先 ----
// 設定の Click'n'Load の接続先。ほかの PC の時は、その PC を呼ぶ権限をもらっていなければ例外
async function cnlBase(override?: string): Promise<string> {
  const base = normalizeCnlUrl(override ?? (await getSettings()).cnlUrl);
  if (!base) throw new Error(INVALID_CNL_URL);
  if (!isLocalCnl(base) && !(await browser.permissions.contains({ origins: [cnlPermissionPattern(base)] }))) {
    throw new Error(
      `${new URL(base).host} の JD2 を呼ぶ許可がありません。設定の画面で「つながるか確かめる」を押して許可してください`,
    );
  }
  return base;
}

// JD2 につながるか（ページの自己診断と、設定の画面の「つながるか確かめる」）
export async function checkCnl(url?: string): Promise<{ version: string } | { error: string }> {
  try {
    return { version: await cnlCheck(await cnlBase(url)) };
  } catch (e) {
    return { error: errorText(e) };
  }
}

// ---- 送る ----
// ページから届いた頼みを確かめる。送れる URL の形だけ、数は SEND_MAX まで
function readSend(msg: Record<string, unknown>): { urls: string[]; opts: SendOptions; closeTab: boolean } | null {
  const urls = msg.urls;
  if (!Array.isArray(urls) || !urls.length || urls.length > SEND_MAX || !urls.every(isSendableUrl)) return null;
  return {
    urls: [...new Set(urls)],
    opts: {
      password: typeof msg.password === 'string' ? msg.password : '',
      dir: typeof msg.dir === 'string' ? msg.dir : '',
      autoStart: !!msg.autoStart,
    },
    closeTab: !!msg.closeTab,
  };
}

// 送れたあと：履歴に残し、ダウンロード済みの見届けに回す
async function afterSent(urls: string[], dir: string, tabId: TabId | undefined): Promise<void> {
  await recordHistory(urls, dir);
  markDone(urls, tabId).catch((e: unknown) => console.warn(e));
}

// Gofile のページの「送る」。JD2 に接続できない時は未送信に取っておく
export async function sendFromPage(msg: Record<string, unknown>, tab: { id?: TabId; url?: string }): Promise<SendReply> {
  const req = readSend(msg);
  if (!req) return { error: '送れる Gofile の URL ではありません' };
  const page = tab.url || 'https://gofile.io/';
  // ページは平文を持たないので、覚えているパスワードは ID で頼まれる
  if (!req.opts.password && typeof msg.passwordId === 'string') req.opts.password = await storedPassword(msg.passwordId);
  try {
    await cnlAdd(await cnlBase(), req.urls, req.opts, page);
  } catch (e) {
    if (!(e instanceof CnlOffline)) return { error: errorText(e) };
    await addUnsent(req.urls, req.opts, page);
    await scheduleResend();
    return { queued: true };
  }
  await afterSent(req.urls, req.opts.dir, tab.id);
  if (req.closeTab && tab.id != null) {
    const id = tab.id;
    setTimeout(() => browser.tabs.remove(id).catch(() => {}), CLOSE_DELAY);
  }
  return { ok: true };
}

// ---- 送り直す ----
// 取っておいた送信を古い順に送り直す。JD2 にまだ接続できなければそこでやめる。
// auto: 自動の送り直し。送り直し中なら黙ってやめ、失敗の印が付いた項目は送らない。何も知らせることがなければ null
let resending = false;
export async function resendUnsent({ auto = false } = {}): Promise<Notice | null> {
  const head = auto ? 'JDownloader 2 が起動したので、' : '';
  if (resending) return auto ? null : { message: '未送信を送り直しているところです。少し待ってください', level: 'warning' };
  resending = true;
  let sent = 0;
  let error: unknown = null;
  try {
    const targets = (await loadUnsent()).filter((e) => !auto || !e.failed);
    if (!targets.length) return auto ? null : { message: '未送信の URL はありません', level: 'success' };
    const base = await cnlBase();
    for (const e of targets) {
      // 送り直しの間に破棄されたものは送らない
      if (!(await getUnsent()).list.some((x) => x.id === e.id)) continue;
      try {
        await cnlAdd(base, e.urls, e, e.page || 'https://gofile.io/');
      } catch (err) {
        error = err;
        if (err instanceof CnlOffline) break;
        const failed = { at: Date.now(), message: errorText(err) };
        await updateUnsent((list) => list.map((x) => (x.id === e.id ? { ...x, failed } : x)));
        continue;
      }
      sent += e.urls.length;
      await updateUnsent((list) => list.filter((x) => x.id !== e.id));
      await afterSent(e.urls, e.dir, undefined);
    }
  } catch (e) {
    error = e; // 接続先の形が違う・許可がない
  } finally {
    resending = false;
    await scheduleResend().catch(() => {});
  }
  if (!sent && !error) return null;
  if (!error) return { message: `${head}未送信だった ${sent} 件の URL を JDownloader 2 へ送りました`, level: 'success' };
  const offline = error instanceof CnlOffline;
  // 自動で送っている途中で JD2 に接続できなくなった時は、次の確認に任せて黙っている
  if (auto && offline && !sent) return null;
  const left = unsentUrlCount((await getUnsent()).list);
  return {
    message:
      `${head}${sent ? `${sent} 件は送りましたが、` : ''}残りの ${left} 件を送れませんでした: ${errorText(error)}` +
      (offline ? '' : '（JD2 が受け付けなかった項目は自動では送り直しません。「未送信」の一覧で確かめてください）'),
    level: 'error',
  };
}

// 自動の送り直しのアラームを、設定と未送信に合わせて掛ける・外す。soon: 少しあとに 1 回目を確かめる（設定を変えた時など）
export async function scheduleResend(soon = false): Promise<void> {
  const { cnlAutoResend } = await getSettings();
  const targets = (await getUnsent()).list.filter((e) => !e.failed);
  if (!cnlAutoResend || !targets.length) {
    await browser.alarms.clear(CNL_RESEND_ALARM);
    return;
  }
  if (!soon && (await browser.alarms.get(CNL_RESEND_ALARM))) return;
  await browser.alarms.create(CNL_RESEND_ALARM, {
    periodInMinutes: RESEND_PERIOD_MIN,
    delayInMinutes: soon ? 0.05 : RESEND_PERIOD_MIN,
  });
}

// アラームが鳴った時。JD2 が起動していれば送り直し、結果を開いている Gofile のタブに知らせる
export async function autoResendTick(): Promise<void> {
  if (resending) return;
  const base = await cnlBase().catch(() => null);
  if (
    !base ||
    !(await cnlCheck(base).then(
      () => true,
      () => false,
    ))
  )
    return;
  const notice = await resendUnsent({ auto: true });
  if (notice) await broadcastNotice(notice);
}

// 開いている Gofile のタブ（の中のブリッジ）に知らせる。ページの中の画面がトーストで出す
async function broadcastNotice(notice: Notice): Promise<void> {
  for (const t of await browser.tabs.query({})) {
    if (t.id == null || !/^https:\/\/(www\.)?gofile\.io\//.test(tabUrl(t))) continue;
    await browser.tabs.sendMessage(t.id, { type: 'cnlNotice', ...notice }).catch(() => {});
  }
}
