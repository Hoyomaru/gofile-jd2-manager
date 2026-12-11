// JD2（JDownloader 2）で落とし終えたかの見届けで使う、決まりごとと判定（chrome API も JD2 も触らない）。
// JD2 を呼ぶのは src/background/jd2.ts、記録を書くのは src/background/done.ts。
// 考え方は linkex-jd2 の src/shared/jd2-status.ts・jd-watch.ts・jd-url.ts と同じ（書き写して、この拡張機能に合わせた）
import { contentIdFromUrl } from './gofile';

// 送ったのに、JD2 の一覧（ダウンロード一覧・リンクグラバー）にこの時間たっても出てこなければ、待ちから外す（済みにしない）
export const NOT_SEEN_MS = 10 * 60_000;
// 待ちがこの時間を超えたら、待ちから外す（済みにしない）
export const PENDING_MAX_MS = 7 * 86_400_000;
// 見えていたリンクが一覧から消えた時、この回数続けて消えていたら判断する
// （JD2 の起動直後などは、一覧が一時的に空で返ることがあるため）
export const MISSING_CHECKS = 2;
// 消えるまでの間に受け取れたとみなす量の、速さからの見込みに掛けるゆとり
const SPEED_SLACK = 2;

// JD2 の一覧（downloadsV2/queryLinks・linkgrabberv2/queryLinks）の 1 件。頼んだ項目だけが入る
export interface JdLink {
  uuid: number;
  url?: string;
  bytesLoaded?: number;
  bytesTotal?: number;
  speed?: number;
  finished?: boolean;
  running?: boolean;
  enabled?: boolean;
  skipped?: boolean;
  status?: string;
  statusIconKey?: string;
}

/**
 * JD2 のダウンロード一覧のリンクを、こちらから見た状態にまとめる。
 * - done: 完了
 * - truncated: JD2 は完了にしたが、受け取った量が全体に足りない（途中で切られて、受け取れた分で完了にされた）
 * - failed: JD2 があきらめた（エラーで止まった）。JD2 で再試行されることもある
 * - held: 無効にされた・スキップされた（利用者が JD2 で操作した、など）
 * - active: 待ち・ダウンロード中・JD2 が自分で再試行するまでの待ち時間
 */
export type JdLinkState = 'done' | 'truncated' | 'failed' | 'held' | 'active';

export function jdLinkState(link: JdLink): JdLinkState {
  if (link.finished) {
    if (link.statusIconKey && link.statusIconKey !== 'true') return 'failed';
    const total = link.bytesTotal ?? -1;
    return total > 0 && (link.bytesLoaded ?? 0) < total ? 'truncated' : 'done';
  }
  if (link.statusIconKey === 'false') return 'failed';
  if (link.enabled === false || link.skipped) return 'held';
  return 'active';
}

// JD2 のリンクの URL から、送った Gofile のコンテンツの ID を取り出す。
// Gofile のリンクは、送ったフォルダの URL（https://gofile.io/d/<contentId>）のまま一覧に入る。
// JD2 は directhttp:// を付けて持つこともあるので、外してから見る
export const jdContentId = (url: string | undefined): string | null =>
  url ? contentIdFromUrl(url.replace(/^directhttp:\/\//i, '')) : null;

// JD2 の一覧を、コンテンツの ID ごとにまとめる（Gofile のものでないリンクは入れない）
export function linksByContent(links: JdLink[]): Map<string, JdLink[]> {
  const map = new Map<string, JdLink[]>();
  for (const l of links) {
    const id = jdContentId(l.url);
    if (!id) continue;
    const list = map.get(id);
    if (list) list.push(l);
    else map.set(id, [l]);
  }
  return map;
}

// 最後に JD2 の一覧で見た、1 つのリンクの様子（消えた時の判断に使う）
export interface SeenLink {
  bytes: number;
  // 全体の大きさ（分からなければ 0）
  total: number;
  // バイト/秒
  speed: number;
  at: number;
  // 動いていたか（無効・スキップ・止められていたら false）
  running: boolean;
  // 最後に見た時、完了していたか
  done: boolean;
}

// storage.local の jdPending（JD2 で落とし終えるのを待っているコンテンツ）の 1 件
export interface PendingEntry {
  // 送った時刻
  sentAt: number;
  // 一覧（ダウンロード一覧かリンクグラバー）で最初に見た時刻
  seenAt?: number;
  // 見えていたリンクが、続けて何回消えていたか
  missing?: number;
  // ダウンロード一覧で見たリンク（キーは JD2 のリンクの ID）
  links: Record<string, SeenLink>;
}
export type PendingRecord = Record<string, PendingEntry>;

/**
 * 一覧から消えたリンクが、消える前に受け取り終えていたと言えるか。
 * 最後に見た時に完了していた・最後に見た量で足りている・最後に見た速さなら消えるまでに受け取れた、なら true。
 * 大きさが分からない時は確かめられないので false（済みにしない側に倒す）
 */
export function finishedBeforeMissing(seen: SeenLink, now: number): boolean {
  if (seen.done) return true;
  if (seen.total <= 0) return false;
  if (seen.bytes >= seen.total) return true;
  if (!seen.running || seen.speed <= 0) return false;
  const reachable = seen.bytes + (seen.speed * Math.max(0, now - seen.at) * SPEED_SLACK) / 1000;
  return reachable >= seen.total;
}

const seenOf = (l: JdLink, now: number): SeenLink => ({
  bytes: l.bytesLoaded ?? 0,
  total: Math.max(l.bytesTotal ?? 0, 0),
  speed: l.speed ?? 0,
  at: now,
  running: !!l.running,
  done: jdLinkState(l) === 'done',
});

export type PendingVerdict = 'done' | 'drop' | 'wait';

/**
 * 待っているコンテンツ 1 件を、JD2 の一覧で見た様子からどうするか決める。
 * - downloads: ダウンロード一覧のうち、このコンテンツのリンク
 * - grabbed: リンクグラバーにある、このコンテンツのリンクの数
 * done: 済みにする / drop: 待ちから外す（済みにしない） / wait: 待ちのまま（next を覚える）
 */
export function decidePending(
  entry: PendingEntry,
  downloads: JdLink[],
  grabbed: number,
  now: number,
): { verdict: PendingVerdict; next: PendingEntry } {
  const wait = (next: PendingEntry) => ({ verdict: 'wait' as const, next });
  if (now - entry.sentAt > PENDING_MAX_MS) return { verdict: 'drop', next: entry };

  const seenAt = entry.seenAt ?? (downloads.length || grabbed ? now : undefined);
  const known = Object.keys(entry.links);
  const current = new Set(downloads.map((l) => String(l.uuid)));
  const gone = known.filter((id) => !current.has(id));

  // 完了を見届ける前に消えたリンクがある。続けて消えていたら、最後に見た様子で受け取り終えていたかを見る
  // （受け取り終えていないものが 1 つでもあれば、済みにしない）。完了を見届けてから消えたもの
  // （JD2 の「完了したダウンロードを削除」）は、そのまま完了として数える
  const goneEarly = gone.filter((id) => !entry.links[id]!.done);
  if (goneEarly.length) {
    const missing = (entry.missing ?? 0) + 1;
    if (missing < MISSING_CHECKS) {
      const links = { ...entry.links, ...seenAll(downloads, now) };
      return wait({ ...entry, ...(seenAt ? { seenAt } : {}), missing, links });
    }
    if (!goneEarly.every((id) => finishedBeforeMissing(entry.links[id]!, now))) return { verdict: 'drop', next: entry };
  }
  // 消えたリンクは（受け取り終えていたので）完了として覚えておく
  const links: Record<string, SeenLink> = {};
  for (const id of gone) links[id] = { ...entry.links[id]!, done: true };
  Object.assign(links, seenAll(downloads, now));
  const next: PendingEntry = { sentAt: entry.sentAt, links, ...(seenAt ? { seenAt } : {}) };

  if (!downloads.length && !gone.length) {
    // まだダウンロード一覧にない（リンクグラバーにある・JD2 が読み取り中）。一度も見えないまま時間がたったら外す
    if (!grabbed && !known.length && now - (seenAt ?? entry.sentAt) >= NOT_SEEN_MS) return { verdict: 'drop', next };
    return wait(next);
  }
  // リンクグラバーにまだ残っている（一部だけダウンロード一覧へ移した）間は待つ
  if (grabbed) return wait(next);
  // 全部完了していて、前に見た時から数が変わっていない（JD2 がまだリンクを足している途中ではない）なら済み
  const allDone = Object.values(links).every((s) => s.done);
  const sameCount = known.length === Object.keys(links).length;
  return allDone && sameCount ? { verdict: 'done', next } : wait(next);
}

const seenAll = (downloads: JdLink[], now: number): Record<string, SeenLink> =>
  Object.fromEntries(downloads.map((l) => [String(l.uuid), seenOf(l, now)]));

// ---- JD2 の接続先 ----
// この拡張機能が JD2 を呼べるのは、manifest の host_permissions と、Origin を外す規則（background/origin-rule.ts）が
// 効く http の 127.0.0.1 / localhost だけ。空なら見届けない（送れた時にすぐ済みにする）
export type JdUrlCheck = { ok: true; url: string } | { ok: false; error: string };
const LOCAL_HOSTS = ['127.0.0.1', 'localhost'];

export function checkJdUrl(input: string): JdUrlCheck {
  let text = input.trim();
  if (!text) return { ok: true, url: '' };
  // 「127.0.0.1:3128」のように http:// を書き忘れたものは補う
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = `http://${text}`;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return { ok: false, error: `URL として読めません（例：http://127.0.0.1:3128）` };
  }
  if (url.protocol !== 'http:') return { ok: false, error: 'http で書いてください（例：http://127.0.0.1:3128）' };
  if (!LOCAL_HOSTS.includes(url.hostname)) {
    return { ok: false, error: `このパソコンの中（127.0.0.1 か localhost）だけにできます（${url.hostname} は使えません）` };
  }
  if ((url.pathname !== '/' && url.pathname !== '') || url.search || url.hash || url.username || url.password) {
    return { ok: false, error: 'パスや ? 以降は付けません（例：http://127.0.0.1:3128）' };
  }
  return { ok: true, url: `http://${url.host}` };
}
