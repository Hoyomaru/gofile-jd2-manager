// Gofile のページの中（MAIN world）に「JD2 へ送る」ツールバーとポップアップを出す（gofile-jd2 から移したもの）。
// 画面は Gofile 自身の画面部品（/js/ui/menu.js・popup.js・toast.js）で作り、送る・送り直す・記録を消すなどは
// ブリッジを通して background（src/background/send.ts）に頼む。記録と設定はブリッジが渡してくるもの（getState）を読む。
// Gofile の FileManager と DOM を読むのは gofile-fm.ts だけ。
import {
  ago,
  CONTENT_PATH_RE,
  gofileUrl,
  type HistoryEntry,
  type Notice,
  PW_TTL,
  parseDirs,
  parseSendList,
  type PageCommand,
  type PageUnsent,
  type PriorSend,
  priorSends,
  priorSendText,
  type SendReply,
  unsentUrlCount,
} from '@/utils/cnl';
import { connectBridge, getState, isConnected, onMenu, onNotice, onState, patchState, request } from './bridge-client';
import { gofile, hasFileManager, installCapture, recaptureWasTried } from './gofile-fm';

const LOG = '[Gofile JD2 Manager]';
const NAME = 'Gofile → JD2';
const BAR_ID = 'gtc-jd-bar';
const BANNER_ID = 'gtc-jd-banner';
const URL_FORM_ID = 'gtc-jd-urlform';
const CHOOSE_FORM_ID = 'gtc-jd-choose';
const PENDING_ID = 'gtc-jd-pending';
const SENT_ID = 'gtc-jd-sent';
const QUEUE_LIST_ID = 'gtc-jd-queue';
const DIAG_ID = 'gtc-jd-diag';
// 送る設定の入口（ツールバーが出ない時の案内に使う）
const MENU_HINT = 'ページを右クリックして出る「JD2 へ送る」';

type Level = Notice['level'];
interface SendOpts {
  password?: string;
  // 覚えているパスワードを使う時の ID（平文は background だけが持つ）
  passwordId?: string;
  dir?: string;
  autoStart?: boolean;
  closeTab?: boolean;
}
interface CheckOpts {
  onSent?: () => void;
}

// 入口。jd2-page.content.ts が document_start で呼ぶ
export function startJd2Page(): void {
  // FileManager の捕捉とブリッジへの口渡しは、ページのスクリプトより先に（同期で）行う
  installCapture();
  connectBridge();
  listenPage();
  onState(() => {
    historyRev++;
    onHistoryChange();
    onQueueChange();
  });
  onNotice((n) => notify(n.message, n.level, { quiet: true }));
  onMenu(runMenu);
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
  else boot();
}

const settings = () => getState().settings;
const dirsSetting = () => parseDirs(settings().cnlDirs);
// 送り方を選ばずに送る時の保存先と開始方法
const defaultSendOptions = () => ({ dir: dirsSetting()[0] ?? '', autoStart: settings().cnlAutoStart });

const escapeHtml = (s: unknown) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c as '&']);

// ---------------------------------------------------------------------------
// 仕様変更などの警告バナー（Gofile の画面部品が使えなくても出せるよう素の DOM で作る）
// ---------------------------------------------------------------------------
function showBanner(message: string, detail: string): void {
  const render = () => {
    document.getElementById(BANNER_ID)?.remove();
    const box = document.createElement('div');
    box.id = BANNER_ID;
    box.setAttribute('role', 'alert');
    box.style.cssText =
      'position:fixed;right:16px;bottom:16px;z-index:2147483647;max-width:420px;padding:12px 14px;' +
      'border-radius:12px;background:#2a1215;border:1px solid #f87171;color:#fecaca;' +
      'font:13px/1.6 system-ui,sans-serif;box-shadow:0 8px 24px rgba(0,0,0,.4)';
    const title = document.createElement('div');
    title.style.cssText = 'font-weight:600;margin-bottom:4px;padding-right:20px';
    title.textContent = `${NAME}: ${message}`;
    const body = document.createElement('div');
    body.style.cssText = 'color:#fca5a5;word-break:break-all';
    body.textContent = detail || '';
    const close = document.createElement('button');
    close.textContent = '×';
    close.title = '閉じる';
    close.setAttribute('aria-label', '閉じる');
    close.style.cssText =
      'position:absolute;top:6px;right:10px;background:none;border:0;color:#fecaca;font-size:18px;cursor:pointer';
    close.onclick = () => box.remove();
    box.append(title, body, close);
    document.body.appendChild(box);
  };
  console.error(LOG, message, detail || '');
  document.body ? render() : document.addEventListener('DOMContentLoaded', render, { once: true });
}

// ---------------------------------------------------------------------------
// Gofile の画面部品（boot で読み込む）
//   読み込めなかった時は null のまま。その時も右クリックメニューから prompt / alert の簡易版で使えるようにしておく
// ---------------------------------------------------------------------------
const ui: { openMenu: any; popup: any; toast: any } = { openMenu: null, popup: null, toast: null };

// level 省略は経過の知らせ（簡易版では表示しない）。quiet: 利用者が操作していない時の知らせ（簡易版でも alert を出さない）
function notify(message: string, level: Level = '', { quiet = false } = {}): void {
  if (ui.toast) {
    ui.toast(message, level ? { type: level } : {});
    return;
  }
  (level === 'error' || level === 'warning' ? console.warn : console.log)(LOG, message);
  if (level && !quiet) alert(`${NAME}: ${message}`);
}

// ---------------------------------------------------------------------------
// ページで入れたフォルダのパスワード
//   Gofile 自身はハッシュしか残さないが、JD2 の Gofile プラグインは平文を受け取るので、パスワード入力フォームの送信を
//   横から読んで平文を取っておく（background が storage.local に入れ、Gofile と同じく 24 時間で忘れる）
// ---------------------------------------------------------------------------
let lastPassword: string | null = null; // このタブで最後に入れたもの（ID が合わないサブフォルダ用）

function rememberPassword(ids: unknown[], password: string): void {
  lastPassword = password;
  // 入れてすぐ送る時のために、こちらの記録にも先に入れておく
  const t = Date.now();
  const passwordIds = { ...getState().passwordIds };
  for (const id of ids) if (typeof id === 'string' && id) passwordIds[id] = t;
  patchState({ passwordIds });
  void request('cnlPassword', { ids, password });
}

// 表示中のフォルダのパスワードの渡し方。覚えていれば ID だけ、ID が合わないサブフォルダなら
// このタブで最後に入れたもの、どちらも無ければ空
function pagePassword(): Pick<SendOpts, 'password' | 'passwordId'> {
  const all = getState().passwordIds;
  const now = Date.now();
  for (const id of gofile.folderIds()) {
    if (typeof id !== 'string' || !id) continue;
    const t = all[id];
    if (t && now - t < PW_TTL) return { passwordId: id };
  }
  return gofile.isProtected() && lastPassword ? { password: lastPassword } : {};
}

// ---------------------------------------------------------------------------
// 送信履歴
// ---------------------------------------------------------------------------
let historyRev = 0; // 記録が変わるたびに増やす（送信済みの表示を作り直す目安）
let onHistoryChange = () => {}; // ツールバーができたら差し替える
const loadHistory = (): HistoryEntry[] => getState().history;

// 送信履歴の一覧。Gofile の画面部品が無い時は alert で新しいものだけを見せる
const HISTORY_SHOW = 200;
function openHistory(): void {
  const h = loadHistory();
  if (!h.length) {
    notify('送信履歴はありません', 'success');
    return;
  }
  if (!ui.popup) {
    const lines = h.slice(0, 20).map((e) => `${new Date(e.at).toLocaleString('ja-JP')}  ${e.url}`);
    alert(`${NAME}: 送信履歴（新しい順に ${lines.length} 件 / 全 ${h.length} 件）\n\n${lines.join('\n')}`);
    return;
  }
  const rows = h
    .slice(0, HISTORY_SHOW)
    .map(
      (e) => `<li>
                <div class="text-xs text-slate-400">${escapeHtml(`${new Date(e.at).toLocaleString('ja-JP')} ・ 保存先: ${e.dir || 'JD2 の既定'}`)}</div>
                <div class="truncate font-mono text-xs text-slate-300">${escapeHtml(e.url)}</div></li>`,
    )
    .join('');
  const more = h.length > HISTORY_SHOW ? `<li class="text-xs text-slate-500">ほか ${h.length - HISTORY_SHOW} 件</li>` : '';
  ui.popup.open({
    title: `送信履歴（${h.length} 件）`,
    size: '2xl',
    content: `<p class="mb-3 text-sm text-slate-400">JDownloader 2 へ送った URL です（新しい順に ${HISTORY_SHOW} 件まで）。90 日たったものは消えます。</p>
              <ul class="space-y-2">${rows}${more}</ul>`,
    actions: [
      {
        label: '履歴を消す',
        variant: 'danger',
        onClick: () => {
          if (!confirm(`送信履歴 ${loadHistory().length} 件をすべて消しますか？`)) return false;
          void request<object>('cnlClearHistory').then((r) =>
            'error' in r ? notify(r.error, 'error') : notify('送信履歴を消しました', 'success'),
          );
          return undefined;
        },
      },
      { label: '閉じる', variant: 'ghost' },
    ],
  });
}

// ---------------------------------------------------------------------------
// 送信
// ---------------------------------------------------------------------------
let sending = false;
const BUSY = '前の送信がまだ終わっていません。少し待ってください';

// 送信中なら知らせて true。送り始める入口はどれも最初にこれで確かめる
function busy(): boolean {
  if (!sending) return false;
  notify(BUSY, 'warning');
  return true;
}

// opts の省いたものは設定の値（closeTab は閉じない）。
//   受け付けたら true、送信中で受け付けなかったら false を、その場で（同期で）返す。
//   ポップアップの onClick はこの値を返し、受け付けなかった時は閉じずに入力を残す
function send(urls: string[], opts: SendOpts = {}): boolean {
  if (busy()) return false;
  sending = true;
  void deliver(urls, { password: '', passwordId: '', closeTab: false, ...defaultSendOptions(), ...opts });
  return true;
}

async function deliver(urls: string[], o: Required<SendOpts>): Promise<void> {
  try {
    notify(`${urls.length} 件の URL を JDownloader 2 へ送信中…`);
    const r = await request<SendReply>('cnlSend', { urls, ...o });
    if ('ok' in r) {
      notify(
        `${urls.length} 件の URL を JDownloader 2 へ送りました。${o.password || o.passwordId ? 'パスワードも渡しています。' : ''}` +
          (o.autoStart ? '自動でダウンロードを開始します' : 'リンクグラバーを確認してください') +
          (o.closeTab ? '。このタブを閉じます' : ''),
        'success',
      );
    } else if ('queued' in r) {
      notify(
        `JDownloader 2 に接続できないため、${urls.length} 件の URL を未送信として取っておきました。` +
          'JD2 を起動すると自動で送り直します（設定でオフにしているときは、ツールバーの「未送信」から送り直してください）',
        'error',
      );
    } else {
      notify(`JDownloader 2 への送信に失敗しました: ${r.error}`, 'error');
    }
  } finally {
    sending = false;
  }
}

// 前に送ったものが含まれていれば、確かめてから送る（設定でオフなら確かめない）。
//   send と同じく、すぐ送り始めたら true、送らなかったら false を同期で返す。確かめるポップアップを出した時も false
//   （呼んだポップアップは開いたままにして、キャンセルしたら入力をやり直せるようにする）。
//   onSent: 確かめたうえで送った時に呼ぶ（呼んだポップアップを閉じるため）。
//   Gofile の画面部品が無い時（簡易版）は、confirm で「すべて送るか」だけを聞く
function sendChecked(urls: string[], opts: SendOpts = {}, { onSent }: CheckOpts = {}): boolean {
  if (busy()) return false;
  const hits: PriorSend[] = settings().cnlWarnDup ? priorSends(urls, loadHistory()) : [];
  if (!hits.length) return send(urls, opts);
  const SHOW = 10;
  if (!ui.popup) {
    const lines = hits.slice(0, SHOW).map((x) => `・${x.url}：${priorSendText(x)}`);
    const more = hits.length > SHOW ? `\n・ほか ${hits.length - SHOW} 件` : '';
    const ok = confirm(
      `${NAME}: 次の ${hits.length} 件は、前に JDownloader 2 へ送っています。\n${lines.join('\n')}${more}\n\n` +
        'すべて送りますか？（OK = すべて送る / キャンセル = 送らない）',
    );
    return ok ? send(urls, opts) : false;
  }
  const dup = new Set(hits.map((x) => x.url));
  const fresh = urls.filter((u) => !dup.has(u));
  // 送れたら確認を閉じ、呼んだポップアップも閉じる。送信中なら確認を開いたままにする
  const go = (list: string[]) => {
    if (!send(list, opts)) return false;
    onSent?.();
    return undefined;
  };
  const rows = hits
    .slice(0, SHOW)
    .map(
      (x) => `<li>
                <div class="truncate font-mono text-xs text-slate-300">${escapeHtml(x.url)}</div>
                <div class="text-xs text-slate-400">${escapeHtml(priorSendText(x))}</div></li>`,
    )
    .join('');
  const more = hits.length > SHOW ? `<li class="text-xs text-slate-500">ほか ${hits.length - SHOW} 件</li>` : '';
  ui.popup.open({
    title: '前に送ったものが含まれています',
    size: 'lg',
    content: `<p class="mb-3 text-sm text-slate-400">次の ${hits.length} 件は、前に JDownloader 2 へ送っています。もう一度送ると、同じものをまたダウンロードすることがあります。</p>
              <ul class="space-y-2">${rows}${more}</ul>`,
    actions: [
      { label: 'キャンセル', variant: 'ghost' },
      ...(fresh.length
        ? [{ label: `前に送っていないものだけ送る（${fresh.length} 件）`, variant: 'secondary', onClick: () => go(fresh) }]
        : []),
      { label: fresh.length ? `すべて送る（${urls.length} 件）` : 'もう一度送る', variant: 'primary', onClick: () => go(urls) },
    ],
  });
  return false;
}

// テキストから URL を取り出して送る。送るものが無いか、送信中で受け付けなかったら false
function sendText(text: string, opts?: SendOpts, check?: CheckOpts): boolean {
  if (busy()) return false;
  const { urls, skipped } = parseSendList(text);
  if (!urls.length) {
    notify('Gofile の URL が見つかりません', 'warning');
    return false;
  }
  if (skipped) notify(`URL として読み取れなかった行 ${skipped} 件は送っていません`, 'warning');
  return sendChecked(urls, opts, check);
}

// ---------------------------------------------------------------------------
// 未送信の URL（取っておくのも送り直すのも background。JD2 が起動したら background が自動で送り直す）
// ---------------------------------------------------------------------------
let onQueueChange = () => {}; // ツールバーができたら差し替える
const loadQueue = (): PageUnsent[] => getState().unsent;

async function resendQueue(): Promise<void> {
  if (busy()) return;
  sending = true;
  try {
    notify(`未送信の ${unsentUrlCount(loadQueue())} 件の URL を JDownloader 2 へ送信中…`);
    const r = await request<Notice | null>('cnlResend');
    if (r && 'error' in r) notify(r.error, 'error');
    else if (r?.message) notify(r.message, r.level);
  } finally {
    sending = false;
  }
}

// 未送信の一覧。Gofile の画面部品が無い時は confirm で送り直すかだけを聞く
function openQueue(): void {
  const q = loadQueue();
  if (!q.length) {
    notify('未送信の URL はありません', 'success');
    return;
  }
  const count = unsentUrlCount(q);
  if (!ui.popup) {
    if (confirm(`${NAME}: 未送信の URL が ${count} 件あります。JDownloader 2 へ送り直しますか？`)) void resendQueue();
    return;
  }
  const SHOW = 5;
  const rows = q
    .map((e) => {
      const meta = [
        new Date(e.at).toLocaleString('ja-JP'),
        `保存先: ${e.dir || 'JD2 の既定'}`,
        e.autoStart ? '自動で開始' : 'リンクグラバーで止める',
        ...(e.hasPassword ? ['パスワードあり'] : []),
        ...(e.passwordExpired ? ['パスワードは 24 時間たったので消しました'] : []),
        ...(e.failed ? [`送れなかった理由: ${e.failed.message}（自動では送り直しません）`] : []),
      ];
      const urls = e.urls
        .slice(0, SHOW)
        .map((u) => `<li class="truncate">${escapeHtml(u)}</li>`)
        .join('');
      const more = e.urls.length > SHOW ? `<li class="text-slate-500">ほか ${e.urls.length - SHOW} 件</li>` : '';
      return `<li class="space-y-1">
                <div class="flex items-start gap-2">
                  <div class="flex-1 text-xs text-slate-400">${escapeHtml(meta.join(' ・ '))}</div>
                  <button type="button" data-gtc-act="drop" data-id="${escapeHtml(e.id)}"
                          class="btn-secondary shrink-0 rounded-lg px-2 py-0.5 text-xs">破棄</button>
                </div>
                <ul class="font-mono text-xs text-slate-300">${urls}${more}</ul></li>`;
    })
    .join('');
  ui.popup.open({
    title: `未送信の URL（${count} 件）`,
    size: '2xl',
    content: `<p class="mb-3 text-sm text-slate-400">JDownloader 2 に接続できなかったときの送信です。JD2 が起動すると自動で送り直します（設定でオフにしていなければ）。</p>
              <ul id="${QUEUE_LIST_ID}" class="space-y-3">${rows}</ul>`,
    actions: [
      {
        label: 'すべて破棄',
        variant: 'danger',
        // 件数は押した時に数え直す（一覧で 1 件ずつ破棄したあとかもしれない）
        onClick: () => {
          const n = unsentUrlCount(loadQueue());
          if (!n) return undefined;
          if (!confirm(`未送信の URL ${n} 件をすべて破棄しますか？`)) return false;
          void request<{ count: number }>('cnlClearUnsent').then((r) =>
            'error' in r ? notify(r.error, 'error') : notify('未送信の URL を破棄しました', 'success'),
          );
          return undefined;
        },
      },
      { label: '閉じる', variant: 'ghost' },
      {
        label: '送り直す',
        variant: 'primary',
        // 送信中なら閉じずに残す（少し待ってからもう一度押せるように）
        onClick: () => {
          if (busy()) return false;
          void resendQueue();
          return undefined;
        },
      },
    ],
  });
}

// ---------------------------------------------------------------------------
// 送り方の入力欄（保存先・開始方法・タブを閉じるか）。URL 指定と「保存先などを選んで送る」で使う
// ---------------------------------------------------------------------------
function sendOptionsHtml({ withCloseTab }: { withCloseTab: boolean }): string {
  const dirs = dirsSetting();
  const options = [...dirs.map((d) => [d, d]), ['', 'JD2 の既定の保存先']]
    .map(([v, l], i) => `<option value="${escapeHtml(v)}" ${i === 0 ? 'selected' : ''}>${escapeHtml(l)}</option>`)
    .join('');
  return `
    <div>
      <label for="gtc-send-dir" class="mb-1.5 block text-xs font-medium text-slate-400">保存先フォルダ</label>
      <select id="gtc-send-dir" name="dir" class="input">${options}</select>
      ${dirs.length ? '' : '<p class="mt-1 text-xs text-slate-500">保存先は ⚙ の設定で複数登録できます</p>'}
    </div>
    <label class="flex items-center gap-2 text-sm text-slate-300">
      <input name="autoStart" type="checkbox" ${settings().cnlAutoStart ? 'checked' : ''}>
      リンクグラバーを経由せずダウンロードを開始する
    </label>
    ${
      withCloseTab
        ? `<label class="flex items-center gap-2 text-sm text-slate-300">
             <input name="closeTab" type="checkbox" ${settings().cnlCloseTab ? 'checked' : ''}>
             送れたらこのタブを閉じる（このフォルダ全体・このファイルを送るとき）
           </label>`
        : ''
    }`;
}

const readSendOptions = (els: any): SendOpts => ({
  dir: els.dir?.value ?? '',
  autoStart: !!els.autoStart?.checked,
  closeTab: !!els.closeTab?.checked,
});

// ---------------------------------------------------------------------------
// 操作：URL を指定して
// ---------------------------------------------------------------------------
function runUrls(): void {
  if (!ui.popup) {
    const text = prompt(
      'Gofile の URL を貼り付けてください（複数ならスペース区切り。ID だけでも可）\n' +
        '※ Gofile の画面部品を読み込めないため簡易版です。パスワードは渡せません。',
    );
    if (text != null) sendText(text.split(/\s+/).join('\n'));
    return;
  }
  ui.popup.open({
    title: 'URL を指定して JDownloader 2 へ送る',
    size: '2xl',
    content: `
      <form id="${URL_FORM_ID}" class="space-y-4" onsubmit="return false">
        <div>
          <label for="gtc-urls" class="mb-1.5 block text-xs font-medium text-slate-400">Gofile の URL（1 行に 1 つ。ID だけでも可。Ctrl+Enter で送る）</label>
          <textarea id="gtc-urls" rows="8" class="input font-mono text-sm" style="height:auto"
                    placeholder="https://gofile.io/d/xxxxxx&#10;https://gofile.io/d/yyyyyy"></textarea>
        </div>
        <div>
          <label for="gtc-urls-pwd" class="mb-1.5 block text-xs font-medium text-slate-400">パスワード（任意）</label>
          <input id="gtc-urls-pwd" type="password" class="input" autocomplete="off" placeholder="JD2 に一緒に渡します">
        </div>
        ${sendOptionsHtml({ withCloseTab: false })}
      </form>`,
    actions: [
      { label: 'キャンセル', variant: 'ghost' },
      {
        label: '送る',
        variant: 'primary',
        // false を返すとポップアップを閉じない（送るものが無い時や、前に送ったものを確かめている時は開いたままにする）
        onClick: (handle: any) => {
          const els = (document.forms as any)[URL_FORM_ID]?.elements;
          if (!els) {
            notify('入力欄を読み取れませんでした。送っていません', 'error');
            return undefined;
          }
          const text = els['gtc-urls']?.value ?? '';
          const password = els['gtc-urls-pwd']?.value ?? '';
          return sendText(text, { ...readSendOptions(els), password }, { onSent: () => handle?.close() }) ? undefined : false;
        },
      },
    ],
  });
  setTimeout(() => document.getElementById('gtc-urls')?.focus(), 50);
}

// 送る設定は拡張機能の設定の画面で変える
function openSettings(): void {
  void request<object>('openOptions').then((r) => {
    if (r && 'error' in r) notify(r.error, 'error');
  });
}

// ---------------------------------------------------------------------------
// 自己診断：Gofile の部品と JD2 への接続を 1 つずつ確かめて一覧にする
//   Gofile の更新で動かなくなった時、どこを直せばいいかを見るためのもの。
//   Gofile の画面部品が読めなくても出せるよう、表示は素の DOM で作る
// ---------------------------------------------------------------------------
let startError: string | null = null; // boot が失敗した理由
type DiagLevel = 'ok' | 'warn' | 'ng' | 'info';
interface DiagRow {
  name: string;
  level: DiagLevel;
  detail: string;
}

// ng: Gofile の仕様変更が疑われる / warn: 状況しだいで正常なこともある / info: 確かめなかった理由
function diagnosePage(): DiagRow[] {
  const rows: DiagRow[] = [];
  const row = (name: string, level: DiagLevel, detail: string) => rows.push({ name, level, detail });
  const onContentPage = CONTENT_PATH_RE.test(location.pathname);

  row('拡張機能とのつながり（ブリッジ）', isConnected() ? 'ok' : 'ng', isConnected() ? 'つながっている' : '記録が届いていない');

  const parts = '画面部品（/js/ui/menu.js・popup.js・toast.js）';
  if (ui.toast) row(parts, 'ok', '読み込めた');
  else if (startError) row(parts, 'ng', startError);
  else row(parts, 'warn', 'まだ読み込み中（少し待ってからもう一度）');

  if (!onContentPage) {
    row('ページの中身', 'info', 'フォルダかファイルのページ（/d/…）で開くと、ファイル管理部分も確かめます');
    return rows;
  }

  const captured = hasFileManager();
  row(
    'FileManager の捕捉（loadSeq）',
    captured ? 'ok' : 'ng',
    captured
      ? '捕捉できた'
      : recaptureWasTried()
        ? '描き直させても捕捉できない（コンストラクタが loadSeq を代入しなくなった？）'
        : '捕捉できない（ファイル管理部分が出るのを待っている、またはコンストラクタが loadSeq を代入しなくなった？）',
  );
  if (!captured) return rows;

  const st = gofile.rawState();
  const hasStatus = !!st && 'status' in st;
  row(
    'state.status',
    hasStatus ? (st.status === 'ready' ? 'ok' : 'warn') : 'ng',
    hasStatus ? `"${st.status}"` : 'state.status がない',
  );
  row(
    'ファイル管理部分（#fm-root）',
    gofile.hasFileManagerRoot() ? 'ok' : 'ng',
    gofile.hasFileManagerRoot() ? 'ある' : '見つからない',
  );

  const bar = gofile.barState();
  if (bar.ready) row('ツールバーを置く場所', 'ok', bar.fileView ? '#fm-root（単一ファイル）' : '#fm-toolbar（フォルダ）');
  else
    row(
      'ツールバーを置く場所',
      bar.problem ? 'ng' : 'warn',
      bar.problem ?? 'まだ準備ができていない（読み込み中・パスワード待ちなど）',
    );

  if (!gofile.isLoaded()) {
    row('フォルダ情報（state.folder）', 'warn', 'まだ読めていない（読み込み中・パスワード待ちなら正常）');
    return rows;
  }
  row('フォルダ情報（state.folder）', 'ok', '読めた');

  const code = gofile.folderCode();
  row(
    'フォルダのコード（folder.code / params.contentId）',
    code ? 'ok' : 'ng',
    code ?? '分からない（「このフォルダ全体」が送れない）',
  );

  if (!st.fileView) {
    const list = gofile.children();
    const bad = list.filter((c) => !c?.id || !c?.type);
    const items = '一覧の項目（folder.children / contents / items）';
    if (!list.length) row(items, 'warn', '0 件（空のフォルダなら正常）');
    else if (bad.length) row(items, 'ng', `${list.length} 件中 ${bad.length} 件に id か type がない`);
    else row(items, 'ok', `${list.length} 件`);

    const folders = list.filter((c) => c?.type === 'folder');
    if (folders.length) {
      const noCode = folders.filter((c) => !c.code).length;
      row(
        'サブフォルダのコード（項目の code）',
        noCode ? 'ng' : 'ok',
        noCode ? `${folders.length} 件中 ${noCode} 件にない` : `${folders.length} 件ともある`,
      );
    }

    const sel = st.selection;
    const selOk = sel instanceof Set || (sel && typeof sel.size === 'number' && typeof sel[Symbol.iterator] === 'function');
    row('選択（state.selection）', selOk ? 'ok' : 'ng', selOk ? `${sel.size} 件を選択中` : 'Set ではない（選択が数えられない）');
  }

  const pw = st.folder?.password;
  if (pw === undefined) row('パスワードの印（folder.password）', 'warn', 'ない（パスワード付きでなければ正常なこともある）');
  else row('パスワードの印（folder.password）', 'ok', pw === true ? 'パスワード付き' : `${pw}`);
  const ids = gofile.folderIds().filter(Boolean);
  row(
    'パスワードを探す ID',
    ids.length ? 'ok' : 'warn',
    ids.length ? `${new Set(ids).size} 個` : 'ない（パスワードを JD2 に渡せない）',
  );

  return rows;
}

async function diagnoseJd2(): Promise<DiagRow> {
  const name = `JDownloader 2（${settings().cnlUrl}）`;
  const r = await request<{ version: string }>('cnlCheck');
  if ('error' in r) return { name, level: 'ng', detail: r.error };
  return { name, level: 'ok', detail: r.version ? `応答あり（${r.version}）` : '応答あり' };
}

const DIAG_MARK: Record<DiagLevel, string> = { ok: '✔', warn: '△', ng: '✖', info: '・' };
const DIAG_COLOR: Record<DiagLevel, string> = { ok: '#86efac', warn: '#fcd34d', ng: '#fca5a5', info: '#cbd5e1' };
const diagText = (rows: DiagRow[]) =>
  [`${NAME} 自己診断（${location.href}）`, ...rows.map((r) => `${DIAG_MARK[r.level]} ${r.name}: ${r.detail}`)].join('\n');

function showDiagnosis(rows: DiagRow[]): void {
  document.getElementById(DIAG_ID)?.remove();
  const ng = rows.filter((r) => r.level === 'ng').length;
  const box = document.createElement('div');
  box.id = DIAG_ID;
  box.setAttribute('role', 'dialog');
  box.setAttribute('aria-label', `${NAME} の自己診断`);
  box.style.cssText =
    'position:fixed;right:16px;bottom:16px;z-index:2147483647;max-width:520px;max-height:80vh;overflow:auto;padding:12px 14px;' +
    `border-radius:12px;background:#0f172a;border:1px solid ${ng ? '#f87171' : '#334155'};color:#e2e8f0;` +
    'font:13px/1.6 system-ui,sans-serif;box-shadow:0 8px 24px rgba(0,0,0,.4)';
  const title = document.createElement('div');
  title.style.cssText = 'font-weight:600;margin-bottom:6px;padding-right:20px';
  title.textContent = ng
    ? `${NAME} の自己診断：おかしいところが ${ng} つ`
    : `${NAME} の自己診断：おかしいところは見つかりませんでした`;
  const list = document.createElement('div');
  for (const r of rows) {
    const line = document.createElement('div');
    line.style.cssText = 'display:flex;gap:6px;word-break:break-all';
    const mark = document.createElement('span');
    mark.style.cssText = `color:${DIAG_COLOR[r.level]};flex:none`;
    mark.textContent = DIAG_MARK[r.level];
    const text = document.createElement('span');
    text.textContent = `${r.name}：${r.detail}`;
    line.append(mark, text);
    list.appendChild(line);
  }
  const note = document.createElement('div');
  note.style.cssText = 'margin-top:6px;color:#94a3b8;font-size:12px';
  note.textContent = '✖ を直すときは README の「Gofile への依存点」を見てください。△ は読み込み中や空のフォルダでも出ます。';
  const copy = document.createElement('button');
  copy.type = 'button';
  copy.textContent = '結果をコピー';
  copy.style.cssText =
    'margin-top:8px;padding:4px 10px;border-radius:8px;border:1px solid #475569;background:#1e293b;color:#e2e8f0;cursor:pointer';
  copy.onclick = () =>
    navigator.clipboard.writeText(diagText(rows)).then(
      () => {
        copy.textContent = 'コピーしました';
      },
      () => {
        copy.textContent = 'コピーできませんでした';
      },
    );
  const close = document.createElement('button');
  close.textContent = '×';
  close.title = '閉じる';
  close.setAttribute('aria-label', '閉じる');
  close.style.cssText =
    'position:absolute;top:6px;right:10px;background:none;border:0;color:#e2e8f0;font-size:18px;cursor:pointer';
  close.onclick = () => box.remove();
  box.append(title, list, note, copy, close);
  document.body.appendChild(box);
  close.focus();
}

async function runDiagnosis(): Promise<void> {
  const rows = diagnosePage();
  rows.push(await diagnoseJd2());
  console.log(LOG, diagText(rows));
  document.body ? showDiagnosis(rows) : alert(diagText(rows));
}

// 右クリックメニュー（background → ブリッジ）から開く
function runMenu(cmd: PageCommand): void {
  if (cmd === 'urls') runUrls();
  else if (cmd === 'unsent') openQueue();
  else if (cmd === 'history') openHistory();
  else if (cmd === 'diagnose') void runDiagnosis();
}

// ---------------------------------------------------------------------------
// ページ全体で 1 回だけ受けるもの（ポップアップの描画のタイミングに左右されないよう、document で受ける）
// ---------------------------------------------------------------------------
function listenPage(): void {
  // Gofile のパスワード入力フォームの送信。Gofile の処理より先に読むため capture で受ける
  document.addEventListener(
    'submit',
    (ev) => {
      const form = (ev.target as Element | null)?.closest?.('form[data-fm="password"]') as HTMLFormElement | null;
      const value = (form?.elements.namedItem('password') as HTMLInputElement | null)?.value;
      if (value) rememberPassword(gofile.passwordFormIds(), value);
    },
    true,
  );

  // 未送信の一覧の「破棄」ボタン
  document.addEventListener(
    'click',
    (ev) => {
      const btn = (ev.target as Element | null)?.closest?.(`#${QUEUE_LIST_ID} [data-gtc-act="drop"]`) as HTMLElement | null;
      if (!btn) return;
      const list = btn.closest(`#${QUEUE_LIST_ID}`);
      btn.closest('li')?.remove();
      if (list && !list.querySelector('[data-gtc-act="drop"]'))
        list.outerHTML = '<p class="text-sm text-slate-400">未送信の URL はありません</p>';
      void request<{ count: number }>('cnlDropUnsent', { id: btn.dataset.id }).then((r) => {
        if ('error' in r) notify(r.error, 'error');
        else if (r.count) notify(`未送信の URL ${r.count} 件を破棄しました`, 'success');
      });
    },
    true,
  );

  // ポップアップをキーボードで確定する。Gofile の popup の確定ボタン（actions）は onClick にしか処理を持たないので、
  // 入力欄から祖先をたどってそのボタンを探し、クリックする（URL 欄で Ctrl+Enter、パスワード欄で Enter → 送る）
  document.addEventListener(
    'keydown',
    (ev) => {
      if (ev.key !== 'Enter' || ev.isComposing) return;
      const t = ev.target as HTMLElement | null;
      const go = (t?.id === 'gtc-urls' && (ev.ctrlKey || ev.metaKey)) || t?.id === 'gtc-urls-pwd';
      if (!t || !go) return;
      ev.preventDefault();
      for (let el = t.parentElement; el && el !== document.body; el = el.parentElement) {
        const btn = [...el.querySelectorAll('button')].find((b) => b.textContent?.trim() === '送る');
        if (btn) return btn.click();
      }
    },
    true,
  );

  // 自己診断の一覧は Esc でも閉じる。開いている間の Esc はこれだけに使い、Gofile（選択の解除など）には渡さない
  document.addEventListener(
    'keydown',
    (ev) => {
      if (ev.key !== 'Escape' || ev.isComposing) return;
      const box = document.getElementById(DIAG_ID);
      if (!box) return;
      ev.preventDefault();
      ev.stopPropagation();
      box.remove();
    },
    true,
  );
}

// ---------------------------------------------------------------------------
// 本体（Gofile の画面部品を読み込んでから動く）
// ---------------------------------------------------------------------------
function boot(): void {
  start().catch((e: unknown) => {
    startError = (e as Error)?.message || String(e);
    showBanner(
      '起動できませんでした',
      `Gofile の仕様が変わった可能性があります。${MENU_HINT}から、簡易版の「URL を指定して JD2 へ送る」は使えます。` +
        `どの部品が読めないかは、同じメニューの「自己診断」で一覧にできます。詳細: ${startError}`,
    );
  });
}

async function start(): Promise<void> {
  const mod = (p: string) =>
    import(/* @vite-ignore */ new URL(p, location.origin).href).catch((e: Error) => {
      throw new Error(`${p} を読み込めません (${e.message})`);
    });
  const [{ openMenu }, { popup }, { toast }] = await Promise.all([
    mod('/js/ui/menu.js'),
    mod('/js/ui/popup.js'),
    mod('/js/ui/toast.js'),
  ]);
  const missing = Object.entries({ openMenu, toast, 'popup.open': popup?.open })
    .filter(([, f]) => typeof f !== 'function')
    .map(([k]) => k);
  if (missing.length) throw new Error(`見つからない関数: ${missing.join(', ')}`);
  Object.assign(ui, { openMenu, popup, toast });

  // ---- 操作：表示中のページから ----
  const NOT_LOADED = 'フォルダ情報を読み込めていません。ページを再読み込みしてください。';
  const NO_CODE = 'このページの Gofile のコードが分かりません。Gofile の仕様が変わった可能性があります。';

  // どれも opts（保存先・開始方法・タブを閉じるか）を省くと設定の値で送る。
  // ページでパスワードを入れていれば、それも渡す。前に送ったものなら確かめてから送る（check は sendChecked に渡す）。
  // 送り始めたら true、送らなかったら（知らせを出して）・確かめている時は false を返す
  const refuse = (message: string, level: Level) => {
    notify(message, level);
    return false;
  };

  // 単一ファイルのページ：表示中のファイル
  function sendCurrentFile(opts: SendOpts = {}, check?: CheckOpts): boolean {
    if (!gofile.isLoaded()) return refuse(NOT_LOADED, 'error');
    const url = gofile.currentFileUrl();
    if (!url) return refuse(NO_CODE, 'error');
    return sendChecked([url], { ...pagePassword(), closeTab: settings().cnlCloseTab, ...opts }, check);
  }

  // フォルダのページ：表示中のフォルダ全体
  function sendCurrentFolder(opts: SendOpts = {}, check?: CheckOpts): boolean {
    if (!gofile.isLoaded()) return refuse(NOT_LOADED, 'error');
    const code = gofile.folderCode();
    if (!code) return refuse(NO_CODE, 'error');
    return sendChecked([gofileUrl(code)], { ...pagePassword(), closeTab: settings().cnlCloseTab, ...opts }, check);
  }

  // フォルダのページ：選択した項目（続けてほかの項目も選ぶことがあるので、タブは閉じない）
  function sendSelected(opts: SendOpts = {}, check?: CheckOpts): boolean {
    if (!gofile.isLoaded()) return refuse(NOT_LOADED, 'error');
    const entries = gofile.selectedEntries();
    if (!entries.length) return refuse('項目が選択されていません', 'warning');
    const folderCode = gofile.folderCode();
    const urls = entries.map((c) => gofile.entryUrl(c, folderCode)).filter((u): u is string => !!u);
    if (urls.length < entries.length)
      notify(`URL が分からない項目 ${entries.length - urls.length} 件は送っていません`, 'warning');
    return urls.length ? sendChecked(urls, { ...pagePassword(), ...opts, closeTab: false }, check) : false;
  }

  // 送るもの・保存先・開始方法・タブを閉じるかを選んで送る
  function openChooser(fileView: boolean): void {
    const sel = gofile.selectionCount();
    const targets: [string, string, boolean][] = fileView
      ? [['file', 'このファイル', false]]
      : [
          ['selected', `選択した項目（${sel}）`, !sel],
          ['folder', 'このフォルダ全体', false],
        ];
    const initial = fileView ? 'file' : sel ? 'selected' : 'folder';
    const radios = targets
      .map(
        ([v, l, disabled]) => `<label class="flex items-center gap-2 text-sm ${disabled ? 'text-slate-500' : 'text-slate-300'}">
           <input type="radio" name="target" value="${v}" ${v === initial ? 'checked' : ''} ${disabled ? 'disabled' : ''}> ${escapeHtml(l)}
         </label>`,
      )
      .join('');
    const pw = pagePassword();
    ui.popup.open({
      title: '保存先などを選んで JDownloader 2 へ送る',
      size: 'lg',
      content: `
        <form id="${CHOOSE_FORM_ID}" class="space-y-4" onsubmit="return false">
          <div class="space-y-1">
            <div class="mb-1.5 text-xs font-medium text-slate-400">送るもの</div>
            ${radios}
            ${pw.password || pw.passwordId ? '<p class="mt-1 text-xs text-slate-500">このページで入れたパスワードも一緒に渡します</p>' : ''}
          </div>
          ${sendOptionsHtml({ withCloseTab: true })}
        </form>`,
      actions: [
        { label: 'キャンセル', variant: 'ghost' },
        {
          label: '送る',
          variant: 'primary',
          // 送れなかった時（送信中・選択が外れた・読み込み前など）は閉じずに残す
          //   （選んだ保存先などをやり直さずに、送るものを選び直したり少し待って押し直したりできるように）
          onClick: (handle: any) => {
            if (busy()) return false;
            const els = (document.forms as any)[CHOOSE_FORM_ID]?.elements;
            if (!els) {
              notify('入力欄を読み取れませんでした。送っていません', 'error');
              return undefined;
            }
            const opts = readSendOptions(els);
            const action = { file: sendCurrentFile, folder: sendCurrentFolder, selected: sendSelected }[
              els.target?.value as 'file' | 'folder' | 'selected'
            ];
            if (!action) return refuse('送るものを選んでください', 'warning');
            // 前に送ったものを確かめたうえで送ったら、このポップアップも閉じる
            return action(opts, { onSent: () => handle?.close() }) ? undefined : false;
          },
        },
      ],
    });
  }

  // ---- ツールバー ----
  const ICON = {
    send: '<svg xmlns="http://www.w3.org/2000/svg" class="size-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 17V3"/><path d="m6 11 6 6 6-6"/><path d="M19 21H5"/></svg>',
    gear: '<svg xmlns="http://www.w3.org/2000/svg" class="size-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/><circle cx="12" cy="12" r="4"/></svg>',
  };

  function iconButton(icon: string, label: string, onClick: (ev: MouseEvent) => void, withText = false): HTMLButtonElement {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = withText ? 'btn-secondary flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-sm' : 'icon-btn';
    b.title = label;
    b.setAttribute('aria-label', label);
    b.innerHTML = withText ? `${icon}<span>${escapeHtml(label)}</span>` : icon;
    b.addEventListener('click', onClick);
    return b;
  }

  function buildBar(fileView: boolean): HTMLDivElement {
    const bar = document.createElement('div');
    bar.id = BAR_ID;
    bar.className = 'panel mb-3 px-2 py-1.5 shadow-lg shadow-black/20';
    if (fileView) bar.classList.add('mx-auto', 'max-w-3xl');
    const row = document.createElement('div');
    row.className = 'flex items-center gap-1.5';

    const title = document.createElement('span');
    title.className = 'px-1 text-sm text-slate-400';
    title.textContent = NAME;
    const spacer = document.createElement('span');
    spacer.className = 'flex-1';

    // 表示中のフォルダ（ファイル）を前に送っていれば出す。中身は updateSentBadge で合わせる
    const sent = document.createElement('span');
    sent.id = SENT_ID;
    sent.className = 'whitespace-nowrap px-1 text-xs text-emerald-400';

    // 未送信の URL がある時だけ出す。件数は updatePending で合わせる
    const pending = document.createElement('button');
    pending.type = 'button';
    pending.id = PENDING_ID;
    pending.className = 'btn-secondary rounded-lg px-2.5 py-1.5 text-sm text-amber-400';
    pending.title = 'JDownloader 2 に接続できず、まだ送れていない URL';
    pending.addEventListener('click', openQueue);

    const sendButton = iconButton(
      ICON.send,
      'JD2 へ送る',
      (ev) => {
        const sel = gofile.selectionCount();
        const left = unsentUrlCount(loadQueue());
        ui.openMenu({
          anchor: ev.currentTarget,
          placement: 'bottom-end',
          items: () => [
            { type: 'label', label: 'JDownloader 2 へ送る' },
            ...(fileView
              ? [{ label: 'このファイル', icon: 'file', onClick: () => void sendCurrentFile() }]
              : [
                  {
                    label: `選択した項目${sel ? `（${sel}）` : ''}`,
                    icon: 'square-check-big',
                    disabled: !sel,
                    onClick: () => void sendSelected(),
                  },
                  { label: 'このフォルダ全体', icon: 'folder-tree', onClick: () => void sendCurrentFolder() },
                ]),
            { label: 'URL を指定して…', icon: 'link', onClick: () => runUrls() },
            { type: 'separator' },
            { label: '保存先などを選んで送る…', icon: 'folder-cog', onClick: () => openChooser(fileView) },
            ...(left ? [{ label: `未送信の URL（${left}）…`, icon: 'rotate-cw', onClick: () => openQueue() }] : []),
            { label: '送信履歴…', icon: 'history', onClick: () => openHistory() },
          ],
        });
      },
      true,
    );

    row.append(title, sent, spacer, pending, sendButton, iconButton(ICON.gear, '送る設定', openSettings));
    bar.appendChild(row);
    updatePending(pending);
    updateSentBadge(sent, fileView);
    return bar;
  }

  // 送信済みの表示。mountBar から DOM が変わるたびに呼ばれるので、表示中の URL と履歴が変わった時だけ作り直す
  function updateSentBadge(el = document.getElementById(SENT_ID), fileView = gofile.isFileView()): void {
    if (!el) return;
    const code = gofile.folderCode();
    const url = fileView ? gofile.currentFileUrl() : code ? gofileUrl(code) : null;
    const key = `${url}|${historyRev}`;
    if (el.dataset.key === key) return;
    el.dataset.key = key;
    const hit = url ? priorSends([url], loadHistory())[0] : null;
    el.style.display = hit ? '' : 'none';
    el.textContent = !hit
      ? ''
      : hit.why === 'files'
        ? `一部送信済み（ファイル ${hit.count} 件・${ago(hit.at)}）`
        : `送信済み（${hit.why === 'folder' ? 'フォルダごと・' : ''}${ago(hit.at)}）`;
    el.title = !hit
      ? ''
      : hit.why === 'files'
        ? 'このフォルダの中のファイルを JDownloader 2 へ送ったことがあります'
        : hit.why === 'folder'
          ? 'このファイルを含むフォルダ全体を JDownloader 2 へ送ったことがあります'
          : 'JDownloader 2 へ送ったことがあります';
  }
  onHistoryChange = () => updateSentBadge();

  function updatePending(el = document.getElementById(PENDING_ID)): void {
    if (!el) return;
    const n = unsentUrlCount(loadQueue());
    el.style.display = n ? '' : 'none'; // Gofile のボタンのクラスが display を決めるので hidden 属性は効かない
    el.textContent = `未送信 ${n}`;
  }
  onQueueChange = () => updatePending();

  // Gofile のファイル管理部分があるのに、一定時間たってもツールバーを置けず、その理由が仕様変更らしい時に警告する
  let hookTimer: ReturnType<typeof setTimeout> | null = null;
  let hookWarned = false;
  function watchHook(): void {
    if (hookWarned || hookTimer || document.getElementById(BAR_ID) || !gofile.hasFileManagerRoot()) return;
    hookTimer = setTimeout(() => {
      hookTimer = null;
      if (document.getElementById(BAR_ID) || !gofile.hasFileManagerRoot()) return;
      const { problem } = gofile.barState();
      if (!problem) return;
      hookWarned = true;
      showBanner(
        'ツールバーを表示できません',
        `Gofile の仕様が変わった可能性があります（${problem}）。${MENU_HINT}の「URL を指定して JD2 へ送る」は使えます。` +
          'どの部品が読めないかは、同じメニューの「自己診断」で一覧にできます。',
      );
    }, 10_000);
  }

  function mountBar(): void {
    gofile.recapture();
    watchHook();
    const existing = document.getElementById(BAR_ID);
    const s = gofile.barState();
    if (!s.ready) {
      existing?.remove();
      return;
    }
    if (existing && existing.dataset.view === String(s.fileView)) {
      updateSentBadge(undefined, s.fileView);
      return;
    }
    existing?.remove();
    const bar = buildBar(!!s.fileView);
    bar.dataset.view = String(s.fileView);
    s.fileView ? s.target!.prepend(bar) : s.target!.insertAdjacentElement('beforebegin', bar);
  }

  // DOM の変更はページ全体で頻繁に起きるので、mountBar は 1 フレームに 1 回にまとめる
  let mountQueued = false;
  const scheduleMount = () => {
    if (mountQueued) return;
    mountQueued = true;
    requestAnimationFrame(() => {
      mountQueued = false;
      mountBar();
    });
  };

  new MutationObserver(scheduleMount).observe(document.documentElement, { childList: true, subtree: true });
  mountBar();
}
