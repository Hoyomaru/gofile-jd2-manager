import { browser } from 'wxt/browser';
import { contentIdFromUrl, nameFromTitle, parseGofileList } from '@/utils/gofile';
import {
  DEFAULTS, RETRY_MAX, withinRetention, makeDoneExport, openResultText,
  type DoneRecord, type LogEntry, type OpenListResult, type Progress, type ScanResult, type Settings, type Status,
} from '@/utils/tab-cleaner';

type SwitchKey = 'autoNotFound' | 'autoDedupe' | 'autoRetry' | 'autoDone';
const SWITCHES: SwitchKey[] = ['autoNotFound', 'autoDedupe', 'autoRetry', 'autoDone'];
const REASON: Record<string, string> = { notFound: '不存在', duplicate: '重複', done: '済み' };
// 理由ごとの札の色（共通の状態色。不存在は注意、重複・済みは目立たせない）
const REASON_TONE: Record<string, string> = { notFound: 'warn', duplicate: '', done: '' };
const REOPEN_ICON =
  '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M13 8a5 5 0 1 1-1.6-3.7"/><path d="M13 2.5v3h-3"/></svg>';

// id の要素を取る。HTML にない id を書いたら、すぐ気づけるよう例外にする
function $<T extends HTMLElement = HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`#${id} がありません`);
  return el as T;
}
const button = (id: string) => $<HTMLButtonElement>(id);

type Filter = 'all' | LogEntry['reason'];
let filter: Filter = 'all';
let log: LogEntry[] = [];
let retentionDays = DEFAULTS.retentionDays;

// 削除処理（1時間ごと）を待たずに、期限切れは表示から外す
const setLog = (entries: LogEntry[]) => {
  log = withinRetention(entries, retentionDays);
};

// ---- 時刻表示 ----
function relTime(at: number): string {
  const s = Math.floor((Date.now() - at) / 1000);
  if (s < 60) return 'たった今';
  if (s < 3600) return `${Math.floor(s / 60)}分前`;
  if (s < 86400) return `${Math.floor(s / 3600)}時間前`;
  if (s < 86400 * 7) return `${Math.floor(s / 86400)}日前`;
  return new Date(at).toLocaleDateString();
}

// ---- 現在の状況 ----
async function refreshStatus(): Promise<void> {
  const st = (await browser.runtime.sendMessage({ type: 'status' }).catch(() => null)) as Status | null;
  if (!st) return;
  $('statTotal').textContent = String(st.total);
  $('statDup').textContent = String(st.duplicates);
  $('statSleep').textContent = String(st.sleeping);
  $('statDup').parentElement?.classList.toggle('warn', st.duplicates > 0);
  $('statRetry').textContent = String(st.retrying);
  $('doneDesc').textContent = `${st.doneCount} 件。消すと、前に送ったものも閉じなくなります`;
  button('clearDone').disabled = !st.doneCount;
  button('exportDone').disabled = !st.doneCount;
  const again = button('retryGaveUp');
  again.hidden = !st.gaveUp;
  again.textContent = `再試行を中止した ${st.gaveUp} タブをもう一度試す`;
  passwordTabs = st.passwordTabs || [];
  const pw = button('gotoPassword');
  pw.hidden = !passwordTabs.length;
  pw.textContent = passwordTabs.length > 1
    ? `パスワード待ちの ${passwordTabs.length} タブへ順に移る`
    : 'パスワード待ちのタブへ移る';
  showProgress(st.scan);
  showReopen(st.reopen ?? null);
}

function showProgress(scan: Progress | null): void {
  button('scan').disabled = !!scan;
  button('scan').textContent = scan ? '整理中…' : '今すぐ全タブを整理';
  $('progress').hidden = !scan;
  $('result').hidden = !!scan;
  if (!scan) return;
  const fill = $('progressFill');
  const bar = $('progressBar');
  if (!scan.total) {
    fill.classList.add('indeterminate');
    fill.style.width = '';
    bar.removeAttribute('aria-valuenow');
    $('progressText').textContent = '準備中…（重複を整理しています）';
  } else {
    const pct = Math.round((scan.done / scan.total) * 100);
    fill.classList.remove('indeterminate');
    fill.style.width = `${pct}%`;
    bar.setAttribute('aria-valuenow', String(pct));
    $('progressText').textContent = `${scan.done} / ${scan.total} タブを確認済み（未読み込みのタブは読み込み直して確認します）`;
  }
}

function showResult(r: ScanResult | undefined): void {
  if (!r) { $('result').textContent = ''; return; }
  if (r.error !== undefined) {
    $('result').textContent = `前回の整理（${relTime(r.at)}）は途中で失敗しました（${r.error}）。拡張機能を再読み込みしてから、もう一度試してください。`;
    return;
  }
  let text = `前回の整理（${relTime(r.at)}）：重複 ${r.duplicates} 件・不存在 ${r.notFound} 件` +
    `${r.done ? `・済み ${r.done} 件` : ''}を閉じました`;
  if (r.unchecked) text += `。確認できなかった ${r.unchecked} 件はそのままです`;
  $('result').textContent = text;
}

// ---- 履歴 ----
// 不存在タブのタイトルは "Content not found · Gofile" なので、意味のある時だけ表示する
const displayName = (e: LogEntry) => nameFromTitle(e.title);

function renderLog(): void {
  const counts: Record<string, number> = { all: log.length, notFound: 0, duplicate: 0, done: 0 };
  for (const e of log) counts[e.reason] = (counts[e.reason] || 0) + 1;
  $('cntAll').textContent = String(counts.all);
  $('cntNotFound').textContent = String(counts.notFound);
  $('cntDuplicate').textContent = String(counts.duplicate);
  $('cntDone').textContent = String(counts.done);

  const items = visibleEntries();
  button('clear').disabled = !log.length;

  const ul = $('log');
  ul.textContent = '';
  if (!items.length) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = log.length ? 'この条件の履歴はありません' : 'まだ閉じたタブはありません';
    ul.append(li);
    return;
  }
  for (const e of items) {
    const id = e.contentId || contentIdFromUrl(e.url) || e.url;
    const name = displayName(e);

    const li = document.createElement('li');
    li.className = 'item';
    li.title = e.url;

    const tag = document.createElement('span');
    tag.className = `tag ${REASON_TONE[e.reason] || ''}`;
    tag.textContent = REASON[e.reason] || e.reason;

    const info = document.createElement('div');
    info.className = 'info';
    const nameEl = document.createElement('div');
    nameEl.className = 'name';
    nameEl.textContent = name || id;
    const meta = document.createElement('div');
    meta.className = 'meta';
    // 30 秒ごとに時刻の文字だけを書き換えられるよう、前に付ける文と時刻を持たせておく（refreshTimes）
    meta.dataset.prefix = name ? `${id} · ` : '';
    meta.dataset.at = String(e.at);
    meta.textContent = meta.dataset.prefix + relTime(e.at);
    info.append(nameEl, meta);

    const btn = document.createElement('button');
    btn.className = 'reopen';
    btn.innerHTML = REOPEN_ICON;
    btn.title = '開き直す（同じタブが開いていればそこへ移動）';
    btn.setAttribute('aria-label', `${name || id} を開き直す`);
    btn.addEventListener('click', () => reopen([e], true));

    li.append(tag, info, btn);
    ul.append(li);
  }
  showReopen(reopenState);
}

const visibleEntries = () => (filter === 'all' ? log : log.filter((e) => e.reason === filter));

// 「○分前」の表示を新しくする。一覧を作り直すと、↻ にあてていたフォーカスやスクロールが外れるので、
// 保存期間を過ぎて外れる履歴がある時だけ作り直し、それ以外は時刻の文字だけを書き換える
function refreshTimes(): void {
  const before = log.length;
  setLog(log);
  if (log.length !== before) { renderLog(); return; }
  for (const meta of document.querySelectorAll<HTMLElement>('#log .meta')) {
    meta.textContent = (meta.dataset.prefix ?? '') + relTime(Number(meta.dataset.at));
  }
}

// 開き直している間は、終わるまで「すべて開く」と ↻ を押せなくし、進み具合を表示する
// （background は開き直しを1つずつしか受け付けない）
let reopenState: Progress | null = null;
function showReopen(state: Progress | null): void {
  reopenState = state;
  const all = button('reopenAll');
  all.disabled = !!state || !visibleEntries().length;
  all.textContent = state && state.total > 1 ? `開いています… ${state.done} / ${state.total}` : 'すべて開く';
  for (const b of document.querySelectorAll<HTMLButtonElement>('#log .reopen')) b.disabled = !!state;
  button('openGo').disabled = !!state || !parseGofileList($<HTMLTextAreaElement>('openText').value).urls.length;
}

// 開き直す。実際の処理は background が行う（まとめて開く時は間隔をあけるので、
// ポップアップを閉じても最後まで開けるように）。
const reopen = (entries: LogEntry[], focus: boolean) =>
  browser.runtime.sendMessage({ type: 'reopen', entries, focus }).catch(() => {});

// ---- 自動処理の1行まとめ（たたんだ時に見える） ----
const SWITCH_LABELS: Record<SwitchKey, string> = { autoNotFound: '不存在', autoDedupe: '重複', autoRetry: '再試行', autoDone: '済み' };
function renderAutoSummary(): void {
  const on = SWITCHES.filter((k) => $<HTMLInputElement>(k).checked).map((k) => SWITCH_LABELS[k]);
  const days = retentionDays > 0 ? `履歴 ${retentionDays}日` : '履歴 無期限';
  $('autoSummary').textContent = `${on.length ? on.join('・') + ' オン' : 'すべてオフ'} ・ ${days}`;
}

// ---- 2回押して確定するボタン（共通の決まりごと） ----
// 1回目でボタンの文字が data-confirm に変わり、4秒以内にもう一度押すと実行する
function confirmTwice(btn: HTMLButtonElement, action: () => void): void {
  const label = btn.textContent;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const reset = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    btn.textContent = label;
    btn.classList.remove('armed');
  };
  btn.addEventListener('click', () => {
    if (timer) { reset(); action(); return; }
    btn.textContent = btn.dataset.confirm ?? label;
    btn.classList.add('armed');
    timer = setTimeout(reset, 4000);
  });
  btn.addEventListener('blur', () => { if (timer) reset(); });
}

// ---- 初期化 ----
async function init(): Promise<void> {
  // 回数は utils/tab-cleaner.ts の RETRY_MAX に合わせる（HTML の文は読み込み前の仮の表示）
  $('retryDesc').textContent = `間隔をあけて最大${RETRY_MAX}回まで。タブは閉じません`;
  const s = (await browser.storage.sync.get(DEFAULTS)) as Settings;
  for (const key of SWITCHES) {
    const sw = $<HTMLInputElement>(key);
    sw.checked = s[key];
    sw.addEventListener('change', () => {
      browser.storage.sync.set({ [key]: sw.checked });
      renderAutoSummary();
    });
  }
  retentionDays = Number(s.retentionDays);
  const retention = $<HTMLSelectElement>('retentionDays');
  retention.value = String(retentionDays);
  renderAutoSummary();
  retention.addEventListener('change', async () => {
    retentionDays = Number(retention.value);
    renderAutoSummary();
    await browser.storage.sync.set({ retentionDays }); // background が期限切れを削除する
    const d = (await browser.storage.local.get('log')) as { log?: LogEntry[] };
    setLog(d.log || []);
    renderLog();
  });

  const data = (await browser.storage.local.get(['log', 'lastScan'])) as { log?: LogEntry[]; lastScan?: ScanResult };
  setLog(data.log || []);
  renderLog();
  showResult(data.lastScan);
  refreshStatus();

  // 自動クローズや整理で履歴が変わった時、再試行の状況が変わった時に表示を更新
  browser.storage.onChanged.addListener((changes, area) => {
    if (area === 'session' && (changes.retry || changes.password)) { refreshStatus(); return; }
    if (area !== 'local') return;
    if (changes.log) { setLog((changes.log.newValue as LogEntry[] | undefined) || []); renderLog(); refreshStatus(); }
    if (changes.lastScan) showResult(changes.lastScan.newValue as ScanResult | undefined);
    if (changes.done) refreshStatus();
  });

  browser.runtime.onMessage.addListener((msg: { type?: string; scan?: Progress | null; reopen?: Progress | null }) => {
    if (msg?.type === 'progress') { showProgress(msg.scan ?? null); if (!msg.scan) refreshStatus(); }
    if (msg?.type === 'reopenProgress') showReopen(msg.reopen ?? null);
  });

  // 「○分前」の表示を更新
  setInterval(() => {
    refreshTimes();
    browser.storage.local.get('lastScan').then((d) => showResult((d as { lastScan?: ScanResult }).lastScan));
  }, 30_000);
}

// ---- たたんだ欄の開き具合を覚える（ポップアップを開き直しても同じ形で出す）----
// 覚えておけなくても（プライベートウィンドウなど）動きは変わらないので、失敗は無視する
for (const id of ['auto', 'openBox']) {
  const box = $<HTMLDetailsElement>(id);
  const key = `open:${id}`;
  try { box.open = localStorage.getItem(key) === '1'; } catch { /* 覚えていない形で出す */ }
  box.addEventListener('toggle', () => {
    try { localStorage.setItem(key, box.open ? '1' : '0'); } catch { /* 覚えられなくてもよい */ }
  });
}

document.querySelectorAll<HTMLButtonElement>('.chip').forEach((chip) => {
  chip.addEventListener('click', () => {
    filter = (chip.dataset.filter ?? 'all') as Filter;
    document.querySelectorAll('.chip').forEach((c) => {
      c.classList.toggle('active', c === chip);
      c.setAttribute('aria-pressed', String(c === chip));
    });
    renderLog();
  });
});

button('scan').addEventListener('click', async () => {
  showProgress({ done: 0, total: 0 });
  // background はすぐに応答する。進捗は progress メッセージ、結果は lastScan の変化で届く
  const r = await browser.runtime.sendMessage({ type: 'scanAll' }).catch(() => null);
  if (!r) {
    showProgress(null);
    $('result').textContent = '整理を始められませんでした（応答がありません）。拡張機能を再読み込みしてから、もう一度試してください。';
    return;
  }
  refreshStatus();
});

// 再試行を中止したタブの回数を数え直して、間隔をあけて再読み込みしてもらう。
// 押すとすぐに中止の印が消えるので、ボタンは storage の変化で隠れる
button('retryGaveUp').addEventListener('click', async () => {
  const btn = button('retryGaveUp');
  btn.disabled = true;
  await browser.runtime.sendMessage({ type: 'retryGaveUp' }).catch(() => null);
  btn.disabled = false;
  refreshStatus();
});

button('reopenAll').addEventListener('click', () => reopen(visibleEntries(), false));

// パスワード待ちのタブへ移る。押すたびに次のタブへ（ポップアップは開いたまま）
let passwordTabs: number[] = [];
let passwordIndex = 0;
button('gotoPassword').addEventListener('click', () => {
  if (!passwordTabs.length) return;
  const tabId = passwordTabs[passwordIndex++ % passwordTabs.length];
  browser.runtime.sendMessage({ type: 'focusTab', tabId }).catch(() => {});
});

// ---- URL をまとめて開く ----
// OPEN_CONFIRM 件を超える時は、2 回押して確定する（1 回目で件数を見せる）
const OPEN_CONFIRM = 30;
const openText = $<HTMLTextAreaElement>('openText');
const openGo = button('openGo');
let openArmed: ReturnType<typeof setTimeout> | null = null;
function disarmOpen(): void {
  if (openArmed) clearTimeout(openArmed);
  openArmed = null;
  openGo.classList.remove('armed');
  openGo.textContent = '開く';
}
function renderOpenCount(): void {
  disarmOpen();
  const { urls, skipped } = parseGofileList(openText.value);
  openGo.disabled = !urls.length || !!reopenState;
  $('openCount').textContent = urls.length || skipped
    ? `${urls.length} 件${skipped ? `・読み取れない行 ${skipped}` : ''}`
    : '';
}
openText.addEventListener('input', () => { $('openResult').textContent = ''; renderOpenCount(); });
openGo.addEventListener('click', async () => {
  const text = openText.value;
  const n = parseGofileList(text).urls.length;
  if (n > OPEN_CONFIRM && !openArmed) {
    openGo.textContent = `もう一度押すと ${n} 件開きます`;
    openGo.classList.add('armed');
    openArmed = setTimeout(disarmOpen, 4000);
    return;
  }
  disarmOpen();
  const r = (await browser.runtime.sendMessage({ type: 'openList', text }).catch(() => null)) as OpenListResult | null;
  $('openResult').textContent = openResultText(r);
  if (r && !('busy' in r) && !('error' in r)) { openText.value = ''; renderOpenCount(); }
});

// 履歴の書き込みは background が 1 本の列で行うので、消すのも background に頼む（storage を直接書かない）
confirmTwice(button('clear'), () => { browser.runtime.sendMessage({ type: 'clearLog' }).catch(() => {}); });
confirmTwice(button('clearDone'), () => { browser.runtime.sendMessage({ type: 'clearDone' }).then(refreshStatus).catch(() => {}); });

// ---- 済みの記録の書き出し・読み込み ----
// 書き出しはここでファイルにして保存する（読むだけなので background を通さない）。
// 読み込みはファイルを選ぶ間にポップアップが閉じることがあるので、読み込みの画面（import.html）をタブで開く
button('exportDone').addEventListener('click', async () => {
  const { done = {} } = (await browser.storage.local.get('done')) as { done?: DoneRecord };
  const blob = new Blob([JSON.stringify(makeDoneExport(done), null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `gofile-tab-cleaner-done-${new Date().toLocaleDateString('sv-SE').replaceAll('-', '')}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
});
button('importDone').addEventListener('click', () => {
  browser.tabs.create({ url: browser.runtime.getURL('/import.html') }).catch(() => {});
});

init();
