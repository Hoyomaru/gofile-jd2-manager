// JD2 へ送る（Click'n'Load）ときの決まりごと。chrome API も JD2 も触らない（background・ページの中・テストから使う）。
// gofile-jd2（ユーザースクリプト）から移したもの。送る URL の形・保存先・送信履歴・未送信の形はここにまとめる。
//   送る処理は src/background/send.ts（記録を書くのもここだけ）、JD2 を呼ぶのは src/background/cnl.ts、
//   Gofile のページの中の画面は src/page/jd2-page.ts。

// ---- Click'n'Load の接続先 ----
export const DEFAULT_CNL_URL = 'http://127.0.0.1:9666';
export const INVALID_CNL_URL = "Click'n'Load の接続先の形が正しくありません（例: http://127.0.0.1:9666）";
const LOCAL_HOSTS = ['127.0.0.1', 'localhost'];

// 接続先を整える。空なら既定値、スキームが無ければ http:// を補う。http / https の URL として読めなければ null
export function normalizeCnlUrl(value: unknown): string | null {
  let v = String(value ?? '').trim();
  if (!v) return DEFAULT_CNL_URL;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(v)) v = `http://${v}`;
  try {
    const u = new URL(v);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.href.replace(/\/+$/, '');
  } catch {
    return null;
  }
}

// このパソコンの中の JD2 か（manifest の host_permissions で呼べる）。ほかの PC なら、使う前に権限をもらう
export function isLocalCnl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'http:' && LOCAL_HOSTS.includes(u.hostname);
  } catch {
    return false;
  }
}

// ほかの PC の JD2 を呼ぶ時に頼む権限（optional_host_permissions のうち、その PC の分だけ）
export const cnlPermissionPattern = (url: string): string => `${new URL(url).origin}/*`;

// ---- 保存先フォルダ ----
// 1 行に 1 つ（| で区切っても可）。先頭が既定。空なら JD2 の既定の保存先
export function parseDirs(text: unknown): string[] {
  const s = Array.isArray(text) ? text.join('\n') : String(text ?? '');
  return [
    ...new Set(
      s
        .split(/\r?\n|\|/)
        .map((x) => x.trim())
        .filter(Boolean),
    ),
  ];
}

// 保存先フォルダの中の、パッケージ名（Gofile のフォルダ名）のフォルダ。
//   区切り文字は保存先に書かれているものに合わせる（Windows なら \、Linux・macOS なら /）。
//   JD2 は dir の区切りを直さないので、Linux・macOS の JD2 に \ を渡すと「Downloads\名前」という
//   1 つのフォルダになってしまう。区切りが書かれていなければ / にする（Java は Windows でも / を受け付ける）。
//   JD2 は dir をパッケージの保存先としてそのまま上書きする（「フォルダ構成を受継ぐ」などのサブフォルダ分けが消える）ので、
//   末尾に <jd:packagename> を付ける。利用者が自分で <jd:…> を書いた時はそのまま渡す
export function packageDir(dir: string): string {
  if (/<jd:/i.test(dir)) return dir;
  const sep = dir.match(/[\\/]/)?.[0] ?? '/';
  return `${dir.replace(/[\\/]+$/, '')}${sep}<jd:packagename>`;
}

export interface SendOptions {
  password: string;
  dir: string;
  autoStart: boolean;
}

// /flashgot に送る本文。/flash/add は autostart を受け付けないので、autostart を扱える /flashgot へ送る。
//   autostart=1 でリンクグラバーの確認を飛ばしてダウンロードを開始する（"1" 以外は無効扱い）。
//   パスワードは URL と同じ行数で並べる（dpass: ダウンロード用、apass: 解凍用）。
//   source: JD2 の許可ダイアログはここからサイト名を取り、一度「許可」すれば覚える（無いと毎回聞かれる）
export function flashgotBody(urls: string[], { password, dir, autoStart }: SendOptions, pageUrl: string): URLSearchParams {
  const body = new URLSearchParams({ urls: urls.join('\n'), referer: pageUrl, source: pageUrl });
  if (autoStart) body.set('autostart', '1');
  if (dir) body.set('dir', packageDir(dir));
  if (password) {
    const lines = urls.map(() => password).join('\n');
    body.set('dpass', lines);
    body.set('apass', lines);
  }
  return body;
}

// ---- 送る URL ----
// Gofile のコード（フォルダの短いコード・UUID の ID・#file= のファイル ID）の形。
//   英数字とハイフンだけ。文中の URL の後ろの 」 ） . 、 などをコードに混ぜない（JD2 に壊れた URL が渡るため）
const CODE = '[A-Za-z0-9-]+';
const CODE_RE = new RegExp(`^${CODE}$`);
// 続きのパス・クエリは / か ? で始まる時だけ読み飛ばす（カンマなどで並べた次の URL を食わない）
const GOFILE_URL_RE = new RegExp(`gofile\\.io/d/(${CODE})(?:[/?][^#\\s,、，」』）)>\\]"']*)?(#file=${CODE})?`, 'gi');
export const CONTENT_PATH_RE = new RegExp(`^/d/(${CODE})(?:/|$)`);
export const FILE_HASH_RE = new RegExp(`^#file=${CODE}`);
// JD2 に渡す URL の形（フォルダ https://gofile.io/d/<コード>、ファイル …/d/<フォルダ>#file=<ID>）
const SEND_URL_RE = new RegExp(`^https://gofile\\.io/d/(${CODE})(?:#file=${CODE})?$`);

export const gofileUrl = (code: string): string => `https://gofile.io/d/${code}`;
export const isSendableUrl = (url: unknown): url is string => typeof url === 'string' && SEND_URL_RE.test(url);
// 1 回に送れる URL の数（ページから届いた頼みを確かめる時の上限）
export const SEND_MAX = 1_000;

// 貼り付けた文から Gofile の URL を取り出す（gofile-dl の parse_content_id を元にしたもの）。
//   個別ファイルの URL（…/d/<フォルダ>#file=<ID>）は #file= を残して、そのファイルだけを送る。
//   URL を含まない行は、ID だけの行（英数字とハイフンで 5 文字以上）なら ID とみなす。
//   どちらでもない空でない行は skipped に数える
export function parseSendList(text: unknown): { urls: string[]; skipped: number } {
  const urls: string[] = [];
  let skipped = 0;
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const id = line.trim();
    if (!id) continue;
    const found = [...line.matchAll(GOFILE_URL_RE)].map((m) => gofileUrl(m[1]!) + (m[2] ?? ''));
    if (found.length) urls.push(...found);
    else if (id.length >= 5 && CODE_RE.test(id)) urls.push(gofileUrl(id));
    else skipped++;
  }
  return { urls: [...new Set(urls)], skipped };
}

// ---- 送信履歴（storage.local の sendHistory）----
// JD2 が受け付けた URL を新しい順に残す。HISTORY_TTL より古いものと HISTORY_MAX を超えた分は消す。
// 前に送ったものを送る時の確認と、ツールバーの「送信済み」の表示に使う。
// 判定は URL の文字列だけで行う（ファイルは …/d/<フォルダ>#file=<ID> なので、フォルダとの関係も分かる）
export const HISTORY_TTL = 90 * 86_400_000;
export const HISTORY_MAX = 2_000;
export interface HistoryEntry {
  url: string;
  at: number;
  dir: string;
}

export function validHistory(raw: unknown, now = Date.now()): HistoryEntry[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((e): e is HistoryEntry => typeof e?.url === 'string' && typeof e.at === 'number' && now - e.at < HISTORY_TTL);
}

// 送った URL を先頭に足す。同じ URL がすでにあれば、時刻を新しくして先頭に移す
export function addHistory(history: HistoryEntry[], urls: string[], dir: string, now = Date.now()): HistoryEntry[] {
  const added = new Set(urls);
  return [...urls.map((url) => ({ url, at: now, dir: dir || '' })), ...history.filter((e) => !added.has(e.url))].slice(
    0,
    HISTORY_MAX,
  );
}

// urls のうち前に送ったもの。
//   why: 'same' 同じ URL / 'folder' ファイルを含むフォルダ全体 / 'files' フォルダの中のファイル（count 件、at は最後に送った時刻）
export interface PriorSend {
  url: string;
  at: number;
  why: 'same' | 'folder' | 'files';
  count?: number;
}
export function priorSends(urls: string[], history: HistoryEntry[]): PriorSend[] {
  const byUrl = new Map<string, HistoryEntry>();
  for (const e of history) if (!byUrl.has(e.url)) byUrl.set(e.url, e);
  const hits: PriorSend[] = [];
  for (const url of urls) {
    const same = byUrl.get(url);
    if (same) {
      hits.push({ url, at: same.at, why: 'same' });
      continue;
    }
    const m = url.match(SEND_URL_RE);
    if (!m) continue;
    const folder = gofileUrl(m[1]!);
    if (url !== folder) {
      const whole = byUrl.get(folder);
      if (whole) hits.push({ url, at: whole.at, why: 'folder' });
      continue;
    }
    const files = history.filter((e) => e.url.startsWith(`${folder}#file=`));
    if (files.length) hits.push({ url, at: Math.max(...files.map((e) => e.at)), why: 'files', count: files.length });
  }
  return hits;
}

export function ago(at: number, now = Date.now()): string {
  const min = Math.floor((now - at) / 60_000);
  if (min < 1) return '1 分以内';
  if (min < 60) return `${min} 分前`;
  const hours = Math.floor(min / 60);
  return hours < 24 ? `${hours} 時間前` : `${Math.floor(hours / 24)} 日前`;
}

export const priorSendText = (x: PriorSend, now = Date.now()): string =>
  x.why === 'same'
    ? `送っています（${ago(x.at, now)}）`
    : x.why === 'folder'
      ? `フォルダ全体を送っています（${ago(x.at, now)}）`
      : `このフォルダのファイル ${x.count} 件を送っています（最後は ${ago(x.at, now)}）`;

// ---- 未送信（storage.local の unsent）----
// JD2 に接続できなかった（起動していないなど）時の送信を取っておき、あとで送り直す。
// JD2 が応答して断った場合や、応答が無かった（タイムアウト。許可ダイアログ待ちのことが多く、許可すれば追加される）場合は取っておかない。
// パスワードは PW_TTL で消す（URL・保存先・開始方法は残すので、送り直すと JD2 の Gofile プラグインがパスワードを聞いてくる）。
// 送り直して JD2 が断った（タイムアウトも含む）項目には failed を付け、自動の送り直しでは送らない（手動の「送り直す」では送る）
export const PW_TTL = 86_400_000;
export interface UnsentEntry extends SendOptions {
  id: string;
  at: number;
  urls: string[];
  // 送ったページ（JD2 の許可ダイアログに出すサイト名）
  page: string;
  passwordExpired?: boolean;
  failed?: { at: number; message: string };
}

// 形の壊れた項目は捨て、PW_TTL を過ぎたパスワードは消す（expired: 消したものがあった）
export function validUnsent(raw: unknown, now = Date.now()): { list: UnsentEntry[]; expired: boolean } {
  if (!Array.isArray(raw)) return { list: [], expired: false };
  let expired = false;
  const list = raw
    .filter((e): e is UnsentEntry => !!e && typeof e.id === 'string' && Array.isArray(e.urls) && e.urls.length > 0)
    .map((e) => {
      if (!e.password || (typeof e.at === 'number' && now - e.at < PW_TTL)) return e;
      expired = true;
      return { ...e, password: '', passwordExpired: true };
    });
  return { list, expired };
}

export const unsentUrlCount = (list: Pick<UnsentEntry, 'urls'>[]): number => list.reduce((n, e) => n + e.urls.length, 0);

// ---- ページで入れたフォルダのパスワード（storage.local の pagePasswords）----
// Gofile 自身はハッシュしか残さないが、JD2 の Gofile プラグインは平文を受け取るので、入力欄から送った値を取っておく。
// Gofile と同じく 24 時間で忘れる。キーは Gofile がパスワードを覚える時と同じ ID
export const PW_MAX = 200;
export type PasswordRecord = Record<string, { p: string; t: number }>;

export function validPasswords(raw: unknown, now = Date.now()): PasswordRecord {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  return Object.fromEntries(
    Object.entries(raw).filter(([, e]) => typeof (e as { p?: unknown })?.p === 'string' && now - (e as { t: number }).t < PW_TTL),
  ) as PasswordRecord;
}

export function addPassword(all: PasswordRecord, ids: unknown[], password: string, now = Date.now()): PasswordRecord {
  const next = { ...all };
  for (const id of new Set(ids)) if (typeof id === 'string' && id) next[id] = { p: password, t: now };
  return Object.fromEntries(
    Object.entries(next)
      .sort((a, b) => b[1].t - a[1].t)
      .slice(0, PW_MAX),
  );
}

// ---- ページの中の画面と、ブリッジ（src/entrypoints/jd2-bridge.content.ts）の間の取り決め ----
// ページの中の画面は chrome API を使えないので、ブリッジを通して background に頼む。
// つなぎ方：ページの中の画面が document_start で MessageChannel を作り、片方の口をこの印の window.postMessage で渡す。
// ブリッジは最初の 1 通だけを受け取り、ページのスクリプトには渡さない（以後のやりとりはその口だけで行う）
export const BRIDGE_HELLO = 'gofile-jd2-manager/hello';
// ブリッジがいる印（<html> の data 属性）。古い gofile-jd2（ユーザースクリプト）が見て、二重にツールバーを出さない
export const BRIDGE_MARK = 'gofileJd2Manager';
// 送る・送り直すなどの頼み（ページ → background）の種類。ブリッジはこれ以外を通さない
export const PAGE_REQUESTS = [
  'cnlSend',
  'cnlCheck',
  'cnlResend',
  'cnlDropUnsent',
  'cnlClearUnsent',
  'cnlClearHistory',
  'cnlPassword',
  'openOptions',
] as const;
export type PageRequest = (typeof PAGE_REQUESTS)[number];

// ページの中の画面が使う記録と設定（ブリッジが storage から読んで渡す。変わるたびに渡し直す）
export interface PageState {
  settings: CnlSettings;
  history: HistoryEntry[];
  unsent: PageUnsent[];
  // パスワードを覚えている ID と、覚えた時刻
  passwordIds: Record<string, number>;
}
// パスワードの平文は渡さない（ほかのタブで入れたものまで、開いている Gofile のページすべてに届いてしまうため）。
// 渡すのは有無だけで、送る時に ID（cnlSend の passwordId）から background が引く
export type PageUnsent = Omit<UnsentEntry, 'password'> & { hasPassword: boolean };

// storage.local の中身から、ページに渡してよい形だけを作る
export function pageRecords(local: Record<string, unknown>, now = Date.now()): Omit<PageState, 'settings'> {
  return {
    history: validHistory(local.sendHistory, now),
    unsent: validUnsent(local.unsent, now).list.map(({ password, ...rest }) => ({ ...rest, hasPassword: !!password })),
    passwordIds: Object.fromEntries(Object.entries(validPasswords(local.pagePasswords, now)).map(([id, e]) => [id, e.t])),
  };
}

// background から届く知らせ（自動の送り直しの結果）と、右クリックメニューから開く画面
export type PageCommand = 'urls' | 'unsent' | 'history' | 'diagnose';

// 送るときの設定（storage.sync。Settings の一部）
export interface CnlSettings {
  cnlUrl: string;
  cnlAutoStart: boolean;
  cnlCloseTab: boolean;
  cnlDirs: string[];
  cnlAutoResend: boolean;
  cnlWarnDup: boolean;
}

// cnlSend の応答
export type SendReply = { ok: true } | { queued: true } | { error: string };
// cnlResend・自動の送り直しの結果（ページにそのまま知らせる）
export interface Notice {
  message: string;
  level: 'success' | 'warning' | 'error' | '';
}
