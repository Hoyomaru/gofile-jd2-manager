// JDownloader 2 の Click'n'Load（既定 http://127.0.0.1:9666）を呼ぶ。Gofile の URL だけを渡し、
// 中身の取得・フォルダ構造・パスワードは JD2 の Gofile プラグインに任せる。
// JD2 のローカル API（jd2.ts）と同じく、呼ぶ前に Origin を外す規則を入れる（origin-rule.ts）。
// 送る（POST）は呼び直さない（JD2 に届いていたら、同じものを二重に足してしまうため）。
import { flashgotBody, type SendOptions } from '@/utils/cnl';
import { installOriginRule } from './origin-rule';

// JD2 に届かなかった（起動していない・接続先が違う）。未送信として取っておく対象
export class CnlOffline extends Error {}

const OFFLINE = '接続できません（JDownloader 2 は起動していますか？ 接続先は正しいですか？）';
const TIMEOUT = 'JDownloader 2 から応答がありません（JD2 に「許可」の確認が出ていないか見てください）';

async function request(
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<{ ok: boolean; status: number; text: string }> {
  await installOriginRule(new URL(url).hostname);
  let res: Response;
  try {
    res = await globalThis.fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs), cache: 'no-store' });
  } catch (e) {
    // 時間切れは JD2 に届いている（許可ダイアログ待ちなど）かもしれないので、未送信には取っておかない
    if ((e as Error)?.name === 'TimeoutError' || (e as Error)?.name === 'AbortError') throw new Error(TIMEOUT);
    throw new CnlOffline(OFFLINE);
  }
  const text = await res.text().catch(() => '');
  return { ok: res.ok, status: res.status, text };
}

// JD2 につながるか確かめ、JD2 のビルド番号（分からなければ ''）を返す。つながらなければ例外
export async function cnlCheck(base: string): Promise<string> {
  const res = await request(`${base}/jdcheck.js`, { method: 'GET' }, 15_000);
  if (!res.ok || !/jdownloader\s*=\s*true/.test(res.text))
    throw new Error(res.ok ? 'JDownloader 2 の応答ではありません' : `HTTP ${res.status}`);
  return res.text.match(/version\s*=\s*'([^']*)'/)?.[1] ?? '';
}

// URL を JD2 に足す。成功の応答本文は JD2 の版で違う（空の 204 もある）ので、2xx なら成功とみなす。
// 初回は JD2 が許可ダイアログへの応答を待ってから返すことがあるので、時間は長めにとる
export async function cnlAdd(base: string, urls: string[], opts: SendOptions, pageUrl: string): Promise<void> {
  const res = await request(`${base}/flashgot`, { method: 'POST', body: flashgotBody(urls, opts, pageUrl) }, 60_000);
  if (!res.ok || /^\s*failed/i.test(res.text)) throw new Error(res.text.trim() || `HTTP ${res.status}`);
}
