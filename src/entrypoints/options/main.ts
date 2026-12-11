// 設定の画面（タブで開く）。履歴の保存期間、JD2 へ送る設定、JD2 の接続先、ダウンロード済みの記録の書き出し・読み込み・消去。
// ポップアップに入れると高さが 600px を超えるので、たまにしか使わないものをここに分けた。
// 済みの記録の書き込みは background の 1 本の列で行う決まりなので、ここから storage.local には書かない
import { browser } from 'wxt/browser';
import { DEFAULTS, makeDoneExport, parseDoneExport, type DoneRecord, type Settings } from '@/utils/tab-cleaner';
import { confirmTwice } from '@/utils/confirm-twice';
import { checkJdUrl } from '@/utils/jd2';
import { cnlPermissionPattern, INVALID_CNL_URL, isLocalCnl, normalizeCnlUrl, parseDirs } from '@/utils/cnl';

// id の要素を取る。HTML にない id を書いたら、すぐ気づけるよう例外にする
function $<T extends HTMLElement = HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`#${id} がありません`);
  return el as T;
}
const button = (id: string) => $<HTMLButtonElement>(id);

function say(el: HTMLElement, text: string, tone: '' | 'warn' | 'ok' = ''): void {
  el.textContent = text;
  el.className = `result ${tone}`.trim();
}

const getDone = async (): Promise<DoneRecord> => ((await browser.storage.local.get('done')) as { done?: DoneRecord }).done ?? {};

// ---- 履歴の保存期間 ----
const retention = $<HTMLSelectElement>('retentionDays');
retention.addEventListener('change', () => {
  // 期限切れの削除は background が行う（保存期間の変化を見ている）
  browser.storage.sync.set({ retentionDays: Number(retention.value) }).catch(() => {});
});

// ---- JD2 へ送る（Click'n'Load）----
// 接続先は欄を離れた時（change）に整えて保存する。形が違う時は保存しない。
// ほかの PC の時は、その PC を呼ぶ権限を「つながるか確かめる」で頼む（権限を頼めるのはボタンを押した時だけ）
const cnlUrl = $<HTMLInputElement>('cnlUrl');
const cnlResult = $('cnlResult');
cnlUrl.addEventListener('change', () => {
  const url = normalizeCnlUrl(cnlUrl.value);
  if (!url) {
    say(cnlResult, `保存していません：${INVALID_CNL_URL}`, 'warn');
    return;
  }
  cnlUrl.value = url;
  say(cnlResult, isLocalCnl(url) ? '' : 'ほかの PC の JD2 です。「つながるか確かめる」を押して、送る許可をしてください');
  browser.storage.sync.set({ cnlUrl: url }).catch(() => {});
});

type CheckCnlReply = { version: string } | { error: string };
button('cnlCheck').addEventListener('click', async () => {
  const btn = button('cnlCheck');
  const url = normalizeCnlUrl(cnlUrl.value);
  if (!url) {
    say(cnlResult, INVALID_CNL_URL, 'warn');
    return;
  }
  if (!isLocalCnl(url)) {
    const granted = await browser.permissions.request({ origins: [cnlPermissionPattern(url)] }).catch(() => false);
    if (!granted) {
      say(cnlResult, `${new URL(url).host} へ送る許可がないので、確かめられません`, 'warn');
      return;
    }
  }
  btn.disabled = true;
  say(cnlResult, '確かめています…');
  const r = (await browser.runtime.sendMessage({ type: 'cnlCheck', url }).catch(() => null)) as CheckCnlReply | null;
  btn.disabled = false;
  if (!r) say(cnlResult, '確かめられませんでした（応答がありません）。拡張機能を再読み込みしてください。', 'warn');
  else if ('error' in r) say(cnlResult, `つながりません：${r.error}`, 'warn');
  else say(cnlResult, `つながりました（JDownloader 2${r.version ? ` ビルド ${r.version}` : ''}）`, 'ok');
});

// 保存先は欄を離れた時に保存する（同じものは 1 つにまとめる）
const cnlDirs = $<HTMLTextAreaElement>('cnlDirs');
cnlDirs.addEventListener('change', () => {
  const dirs = parseDirs(cnlDirs.value);
  cnlDirs.value = dirs.join('\n');
  say($('cnlDirsResult'), dirs.length ? '' : 'JD2 の既定の保存先に送ります');
  browser.storage.sync.set({ cnlDirs: dirs }).catch(() => {});
});

const CNL_SWITCHES = ['cnlAutoStart', 'cnlCloseTab', 'cnlAutoResend', 'cnlWarnDup'] as const;
for (const key of CNL_SWITCHES) {
  const sw = $<HTMLInputElement>(key);
  sw.addEventListener('change', () => {
    browser.storage.sync.set({ [key]: sw.checked }).catch(() => {});
  });
}

// ---- JD2 で落とし終えるのを見届ける ----
// 欄を離れた時（change）に確かめて保存する。形が違う時は保存しない
const jdApiUrl = $<HTMLInputElement>('jdApiUrl');
const jdResult = $('jdResult');
jdApiUrl.addEventListener('change', () => {
  const c = checkJdUrl(jdApiUrl.value);
  if (!c.ok) {
    say(jdResult, `保存していません：${c.error}`, 'warn');
    return;
  }
  jdApiUrl.value = c.url;
  say(jdResult, c.url ? '' : '見届けません（送れた時にすぐ済みにします）');
  browser.storage.sync.set({ jdApiUrl: c.url }).catch(() => {});
});

type CheckJdReply = { version: number } | { error: string };
button('jdCheck').addEventListener('click', async () => {
  const btn = button('jdCheck');
  btn.disabled = true;
  say(jdResult, '確かめています…');
  const r = (await browser.runtime
    .sendMessage({ type: 'checkJd', url: jdApiUrl.value })
    .catch(() => null)) as CheckJdReply | null;
  btn.disabled = false;
  if (!r) say(jdResult, '確かめられませんでした（応答がありません）。拡張機能を再読み込みしてください。', 'warn');
  else if ('error' in r) say(jdResult, r.error, 'warn');
  else say(jdResult, `つながりました（JD2 の版 ${r.version}）`, 'ok');
});

// ---- ダウンロード済みの記録 ----
async function showDoneCount(): Promise<void> {
  const n = Object.keys(await getDone()).length;
  $('doneDesc').textContent = `${n} 件。消すと、前に送ったものも閉じなくなります`;
  button('clearDone').disabled = !n;
  button('exportDone').disabled = !n;
}

// 書き出しはここでファイルにして保存する（読むだけなので background を通さない）
button('exportDone').addEventListener('click', async () => {
  const blob = new Blob([JSON.stringify(makeDoneExport(await getDone()), null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `gofile-tab-cleaner-done-${new Date().toLocaleDateString('sv-SE').replaceAll('-', '')}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
});

confirmTwice(button('clearDone'), () => {
  browser.runtime.sendMessage({ type: 'clearDone' }).catch(() => {});
});

// 読み込み：選んだファイルの中身を確かめて件数を見せ、「読み込む」で background に合わせてもらう
type ImportReply = { added: number; updated: number; total: number; invalid?: number } | { error: string };
const file = $<HTMLInputElement>('file');
const go = button('go');
const preview = $('preview');
const result = $('result');
let pending: DoneRecord | null = null;

file.addEventListener('change', async () => {
  pending = null;
  go.disabled = true;
  say(result, '');
  const f = file.files?.[0];
  if (!f) {
    say(preview, '');
    return;
  }
  let data: unknown;
  try {
    data = JSON.parse(await f.text());
  } catch {
    say(preview, 'JSON として読めませんでした。「書き出す」で作ったファイルを選んでください。', 'warn');
    return;
  }
  const parsed = parseDoneExport(data);
  if (!parsed) {
    say(preview, '済みの記録のファイルではありません。「書き出す」で作ったファイルを選んでください。', 'warn');
    return;
  }
  const n = Object.keys(parsed.done).length;
  let text = `${n} 件の記録があります`;
  if (parsed.invalid) text += `。形の違う ${parsed.invalid} 件は読み込みません`;
  say(preview, text, n ? '' : 'warn');
  if (!n) return;
  pending = parsed.done;
  go.disabled = false;
});

go.addEventListener('click', async () => {
  if (!pending) return;
  go.disabled = true;
  const r = (await browser.runtime.sendMessage({ type: 'importDone', done: pending }).catch(() => null)) as ImportReply | null;
  if (!r) {
    say(result, '読み込めませんでした（応答がありません）。拡張機能を再読み込みしてから、もう一度試してください。', 'warn');
    go.disabled = false;
    return;
  }
  if ('error' in r) {
    say(result, `読み込めませんでした（${r.error}）。`, 'warn');
    go.disabled = false;
    return;
  }
  pending = null;
  say(result, `${r.added} 件を足し、${r.updated} 件の時刻を新しくしました。記録は全部で ${r.total} 件です。`, 'ok');
});

// ---- 初期化 ----
// ほかの画面（ポップアップ・別のタブの設定画面）や background が変えた時も、表示を合わせる
browser.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.done) showDoneCount();
  if (area === 'sync' && changes.retentionDays)
    retention.value = String(changes.retentionDays.newValue ?? DEFAULTS.retentionDays);
  if (area === 'sync' && changes.jdApiUrl && document.activeElement !== jdApiUrl)
    jdApiUrl.value = String(changes.jdApiUrl.newValue ?? DEFAULTS.jdApiUrl);
  if (area === 'sync' && changes.cnlUrl && document.activeElement !== cnlUrl)
    cnlUrl.value = String(changes.cnlUrl.newValue ?? DEFAULTS.cnlUrl);
  if (area === 'sync' && changes.cnlDirs && document.activeElement !== cnlDirs)
    cnlDirs.value = parseDirs(changes.cnlDirs.newValue ?? DEFAULTS.cnlDirs).join('\n');
  for (const key of CNL_SWITCHES)
    if (area === 'sync' && changes[key]) $<HTMLInputElement>(key).checked = !!(changes[key].newValue ?? DEFAULTS[key]);
});

(async () => {
  const s = (await browser.storage.sync.get(DEFAULTS)) as Settings;
  retention.value = String(s.retentionDays);
  jdApiUrl.value = s.jdApiUrl;
  cnlUrl.value = s.cnlUrl;
  cnlDirs.value = parseDirs(s.cnlDirs).join('\n');
  for (const key of CNL_SWITCHES) $<HTMLInputElement>(key).checked = !!s[key];
  await showDoneCount();
})();
