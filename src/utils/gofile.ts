// Gofile の URL と画面の見分け方。Gofile の文言が変わったら、ここだけを直す。
// background・content script・ポップアップ・手動整理で注入する probe のどれからも import して使う
// （WXT がそれぞれの出力に入れる）。

export type ProbeResult = 'notFound' | 'tooMany' | 'password' | null;

// https://gofile.io/d/<contentId> から contentId を取り出す。対象外なら null。
// クエリ (?...) やハッシュ (#...) は無視する。contentId は大文字小文字を区別する。
export function contentIdFromUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:' || !/^(www\.)?gofile\.io$/.test(u.hostname)) return null;
    const m = u.pathname.match(/^\/d\/([A-Za-z0-9]+)\/?$/);
    return m?.[1] ?? null;
  } catch {
    return null;
  }
}

// ---- タブのタイトル ----
// 読み込み中は "Files · Gofile"、不存在は "Content not found · Gofile"、表示後は "<フォルダ名> · Gofile"
export const isLoadingTitle = (title: string | null | undefined): boolean => /^Files\b/.test(title || '');
export const isNotFoundTitle = (title: string | null | undefined): boolean => /^Content not found\b/.test(title || '');

// 履歴に表示するための名前。フォルダ名がわからないタイトル（読み込み中・不存在）なら null
export function nameFromTitle(title: string | null | undefined): string | null {
  const t = (title || '').replace(/\s*·\s*Gofile\s*$/, '').trim();
  if (!t || /^(Content not found|Files)$/.test(t)) return null;
  return t;
}

// ---- 貼り付けた文や拾ったリンクから Gofile の URL を取り出す ----
// 文中の https://gofile.io/d/<id>（#file=<ファイルID> 付きも。https:// を省いた gofile.io/d/<id> も）と、
// 行全体が ID だけの行を受け付ける。https:// がない時は、前が文字・点・スラッシュでないものだけ（notgofile.io を拾わない）。
// ID だけの行は 5 文字以上で数字を含むものに限る（「Download」「Mirror」のような単語を ID と取り違えないため）。
// bareIds: false なら ID だけの行は受け付けない（右クリックで拾った文章など、利用者が並べた一覧でない時）。
// スキームとホスト名は大文字小文字を問わない（Gofile.io・HTTPS://GOFILE.IO も読む）。パスの /d/ と ID は
// contentIdFromUrl と同じく区別する。
// ID の後ろの / やクエリは読み飛ばすが、ASCII の URL の文字だけにし、次の URL が始まる所で止める
// （「…/d/A/,https://…/d/B」「…?x=1、gofile.io/d/B」の B を飲み込まないため）。
// クエリは捨て、#file= だけ残す。同じ URL は 1 つにまとめる。
// 戻り値: { urls, skipped }。skipped = 空行以外で URL を 1 つも読み取れなかった行の数
const anyCase = (s: string) => s.replace(/[a-z]/g, (c) => `[${c}${c.toUpperCase()}]`);
const SCHEME = `${anyCase('http')}[sS]?:\\/\\/`;
const HOST = `(?:${anyCase('www')}\\.)?${anyCase('gofile')}\\.${anyCase('io')}`;
const URL_START = `${SCHEME}|${HOST}\\/d\\/`;
const URL_RE = new RegExp(
  `(?:${SCHEME}|(?<![\\w./-]))${HOST}\\/d\\/([A-Za-z0-9]+)` +
    `(?:[/?](?:(?!${URL_START})[!-"$-~])*)?` + // 0x21〜0x7E のうち # 以外
    '(#file=[A-Za-z0-9-]+)?',
  'g',
);

export interface ParsedList {
  urls: string[];
  skipped: number;
}

export function parseGofileList(text: unknown, { bareIds = true }: { bareIds?: boolean } = {}): ParsedList {
  const urls: string[] = [];
  let skipped = 0;
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const found: string[] = [];
    if (bareIds && /^[A-Za-z0-9]{5,}$/.test(line) && /\d/.test(line)) found.push(`https://gofile.io/d/${line}`);
    else for (const m of line.matchAll(URL_RE)) found.push(`https://gofile.io/d/${m[1]}${m[2] || ''}`);
    if (!found.length) skipped++;
    for (const u of found) if (!urls.includes(u)) urls.push(u);
  }
  return { urls, skipped };
}

// ---- ページの判定（ページ内で実行する）----
// - notFound: タイトルと見出しの両方が一致した時だけ（どちらか片方だけでは閉じない）
// - tooMany: アクセス集中時の「Too many requests」だけが書かれたページ
// - password: パスワードの入力を待っている（JD2 へ送る画面がパスワードを読むのと同じ目印）
export function probe(): ProbeResult {
  // biome-ignore lint/performance/useDomNodeTextContent: 画面に見えている文字だけで判定したい（textContent は script や隠れた要素の文字も拾う）
  if (/^too many requests\.?$/i.test((document.body?.innerText || '').trim())) return 'tooMany';
  const h1Ok = [...document.querySelectorAll('main h1')].some((h) => h.textContent?.trim() === 'This content does not exist');
  if (isNotFoundTitle(document.title) && h1Ok) return 'notFound';
  return document.querySelector('form[data-fm="password"]') ? 'password' : null;
}
