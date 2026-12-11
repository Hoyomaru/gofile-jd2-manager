// JDownloader 2 のローカル API（JD2 の詳細設定の「Deprecated Api」、既定 http://127.0.0.1:3128）を呼ぶ。
// 引数は JSON にして URL エンコードし、順番どおり `?a&b` の形で渡す。応答は { data: ... }。
// JD2 は Origin ヘッダーの付いたリクエストを断るので、呼ぶ前に Origin を外す規則を入れる（origin-rule.ts）。
// 呼び直しの考え方は linkex-jd2 の src/shared/jd2-request.ts と同じ。
import type { JdLink } from '@/utils/jd2';
import { sleep } from './core';
import { installOriginRule } from './origin-rule';

// JD2 にずっとつながらない（起動していない・Deprecated Api がオフ・呼び直しても切られる）
export class JdUnreachable extends Error {}

interface RequestOptions {
  attempts?: number;
  timeoutMs?: number;
}
// 手早く確かめる時（送った時・設定の画面の確認）。JD2 は接続の 2〜3 割をいきなり切るので、5 回までは呼び直す
const QUICK: RequestOptions = { attempts: 5, timeoutMs: 3_000 };

// JD2 を 1 回呼ぶ。切られる・止まるは本文を読み終えるまでのどこでも起きるので、そこまでを 1 回として、少し待って呼び直す
async function requestJd(url: string, { attempts = 8, timeoutMs = 8_000 }: RequestOptions): Promise<unknown> {
  for (let attempt = 0; attempt < attempts; attempt++) {
    // 切られるのは一瞬なので、最初は短く待つ（0.2, 0.4, 0.8, 1.6, 2, 2, 2 秒）
    if (attempt > 0) await sleep(Math.min(200 * 2 ** (attempt - 1), 2_000));
    let res: Response;
    let text: string;
    try {
      res = await globalThis.fetch(url, { signal: AbortSignal.timeout(timeoutMs), cache: 'no-store' });
      text = await res.text();
    } catch {
      continue;
    }
    let json: { data?: unknown; type?: string } | null = null;
    try {
      json = JSON.parse(text);
    } catch {
      // JSON でなければ下でエラーにする
    }
    if (!res.ok || !json) throw new Error(`JD2 のエラー：${json?.type ?? `HTTP ${res.status}`}`);
    return json.data;
  }
  throw new JdUnreachable('JD2 につながりません');
}

async function jd<T>(base: string, options: RequestOptions, path: string, ...params: unknown[]): Promise<T> {
  await installOriginRule();
  const query = params.map((p) => encodeURIComponent(JSON.stringify(p))).join('&');
  return (await requestJd(`${base}/${path}${query ? `?${query}` : ''}`, options)) as T;
}

// JD2 につながるか手早く確かめ、JD2 の版を返す。つながらなければ例外
export const pingJd = (base: string) => jd<number>(base, QUICK, 'jd/version');

const LINK_FIELDS = {
  url: true,
  bytesLoaded: true,
  bytesTotal: true,
  speed: true,
  finished: true,
  running: true,
  enabled: true,
  skipped: true,
  status: true,
  maxResults: -1,
  startAt: 0,
};

// ダウンロード一覧とリンクグラバーを全部取る（JD2 は絞り込めないので、毎回全件）
export async function queryAll(base: string): Promise<{ downloads: JdLink[]; grabbed: JdLink[] }> {
  const downloads = await jd<JdLink[]>(base, {}, 'downloadsV2/queryLinks', LINK_FIELDS);
  const grabbed = await jd<JdLink[]>(base, {}, 'linkgrabberv2/queryLinks', { url: true, maxResults: -1, startAt: 0 });
  return { downloads, grabbed };
}
