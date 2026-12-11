import { browser } from 'wxt/browser';
import { contentIdFromUrl, nameFromTitle, parseGofileList } from '@/utils/gofile';
import {
  DEFAULTS,
  RETRY_MAX,
  withinRetention,
  openResultText,
  type LogEntry,
  type OpenListResult,
  type Progress,
  type QueueStatus,
  type ScanResult,
  type Settings,
  type Status,
} from '@/utils/tab-cleaner';
import { confirmTwice } from '@/utils/confirm-twice';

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
  const again = button('retryGaveUp');
  again.hidden = !st.gaveUp;
  again.textContent = `再試行を中止した ${st.gaveUp} タブをもう一度試す`;
  passwordTabs = st.passwordTabs || [];
  const pw = button('gotoPassword');
  pw.hidden = !passwordTabs.length;
  pw.textContent =
    passwordTabs.length > 1 ? `パスワード待ちの ${passwordTabs.length} タブへ順に移る` : 'パスワード待ちのタブへ移る';
  showProgress(st.scan);
  showQueue(st.queue);
  $('jdPending').textContent = st.jdPending ? `JD2 で落とし終えるのを待っている ${st.jdPending} 件` : '';
}

// ---- 待ち行列 ----
// 残りがある間だけ出す。状態の札：開いています（処理中）・待っています（上限に達した）・一時停止中
let queuePaused = false;
// 「開いています」から「待っています」に変わる時は storage が変わらない（タブの数で決まる）ので、
// 残りがある間は QUEUE_POLL ごとに状況を取り直す
const QUEUE_POLL = 2_000;
let queuePoll: ReturnType<typeof setInterval> | undefined;
function showQueue(q: QueueStatus | undefined): void {
  const box = $('queue');
  box.hidden = !q?.remaining;
  if (!q?.remaining) {
    clearInterval(queuePoll);
    queuePoll = undefined;
  } else queuePoll ??= setInterval(refreshStatus, QUEUE_POLL);
  if (!q?.remaining) return;
  queuePaused = q.paused;
  const [label, tone] = q.paused ? ['一時停止中', ''] : q.waiting ? ['待っています', 'warn'] : ['開いています', 'info'];
  const state = $('queueState');
  state.className = `tag ${tone}`;
  state.textContent = label;
  const text = $('queueText');
  text.textContent = `残り ${q.remaining} 件${q.limit ? ` · 上限 ${q.limit} タブ` : ''}`;
  text.title = q.paused
    ? '「再開」を押すと続きを開きます（ブラウザを起動し直した時も、ここで止まります）'
    : q.waiting
      ? `開いている Gofile のタブが ${q.limit} 個あるので、閉じたら次を開きます`
      : '約1.5秒ずつ間隔をあけて、後ろで開いています（ポップアップを閉じても続きます）';
  button('queueToggle').textContent = q.paused ? '再開' : '一時停止';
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
  if (!r) {
    $('result').textContent = '';
    return;
  }
  if (r.error !== undefined) {
    $('result').textContent =
      `前回の整理（${relTime(r.at)}）は途中で失敗しました（${r.error}）。拡張機能を再読み込みしてから、もう一度試してください。`;
    return;
  }
  let text =
    `前回の整理（${relTime(r.at)}）：重複 ${r.duplicates} 件・不存在 ${r.notFound} 件` +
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
  button('reopenAll').disabled = !visibleEntries().length;
}

const visibleEntries = () => (filter === 'all' ? log : log.filter((e) => e.reason === filter));

// 「○分前」の表示を新しくする。一覧を作り直すと、↻ にあてていたフォーカスやスクロールが外れるので、
// 保存期間を過ぎて外れる履歴がある時だけ作り直し、それ以外は時刻の文字だけを書き換える
function refreshTimes(): void {
  const before = log.length;
  setLog(log);
  if (log.length !== before) {
    renderLog();
    return;
  }
  for (const meta of document.querySelectorAll<HTMLElement>('#log .meta')) {
    meta.textContent = (meta.dataset.prefix ?? '') + relTime(Number(meta.dataset.at));
  }
}

// 開き直す。実際の処理は background が行う（↻ はすぐ開いてそのタブへ移る。
// 「すべて開く」は待ち行列に入れ、間隔をあけて後ろで開く。ポップアップを閉じても続く）。
const reopen = (entries: LogEntry[], focus: boolean) =>
  browser.runtime.sendMessage({ type: 'reopen', entries, focus }).catch(() => {});

// ---- 自動処理の1行まとめ（たたんだ時に見える） ----
const SWITCH_LABELS: Record<SwitchKey, string> = {
  autoNotFound: '不存在',
  autoDedupe: '重複',
  autoRetry: '再試行',
  autoDone: '済み',
};
function renderAutoSummary(): void {
  const on = SWITCHES.filter((k) => $<HTMLInputElement>(k).checked).map((k) => SWITCH_LABELS[k]);
  $('autoSummary').textContent = on.length ? `${on.join('・')} オン` : 'すべてオフ';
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
  // 保存期間は設定の画面で変える。ここでは期限切れの履歴を表示から外すのに使う
  retentionDays = Number(s.retentionDays);
  renderAutoSummary();
  // 待ち行列から同時に開いておく Gofile タブの上限（URL をまとめて開く欄）
  const limit = $<HTMLSelectElement>('openLimit');
  limit.value = String(s.openLimit);
  if (limit.selectedIndex < 0) limit.value = '0';
  limit.addEventListener('change', () => {
    browser.storage.sync.set({ openLimit: Number(limit.value) });
  });

  const data = (await browser.storage.local.get(['log', 'lastScan'])) as { log?: LogEntry[]; lastScan?: ScanResult };
  setLog(data.log || []);
  renderLog();
  showResult(data.lastScan);
  refreshStatus();

  // 自動クローズや整理で履歴が変わった時、再試行の状況が変わった時に表示を更新
  browser.storage.onChanged.addListener(async (changes, area) => {
    if (area === 'session' && (changes.retry || changes.password)) {
      refreshStatus();
      return;
    }
    if (area === 'sync' && changes.openLimit) {
      $<HTMLSelectElement>('openLimit').value = String(changes.openLimit.newValue ?? DEFAULTS.openLimit);
      refreshStatus();
    }
    if (area === 'sync' && changes.retentionDays) {
      retentionDays = Number(changes.retentionDays.newValue ?? DEFAULTS.retentionDays);
      const d = (await browser.storage.local.get('log')) as { log?: LogEntry[] };
      setLog(d.log || []);
      renderLog();
      return;
    }
    if (area !== 'local') return;
    if (changes.log) {
      setLog((changes.log.newValue as LogEntry[] | undefined) || []);
      renderLog();
      refreshStatus();
    }
    if (changes.lastScan) showResult(changes.lastScan.newValue as ScanResult | undefined);
    if (changes.openQueue || changes.jdPending) refreshStatus();
  });

  browser.runtime.onMessage.addListener((msg: { type?: string; scan?: Progress | null }) => {
    if (msg?.type === 'progress') {
      showProgress(msg.scan ?? null);
      if (!msg.scan) refreshStatus();
    }
  });

  // 「○分前」の表示を更新
  setInterval(() => {
    refreshTimes();
    browser.storage.local.get('lastScan').then((d) => showResult((d as { lastScan?: ScanResult }).lastScan));
  }, 30_000);
}

// ---- たたんだ欄（自動処理・URL をまとめて開く）----
// ポップアップの高さ（最大 600px）に収めるため、開くのは一度に 1 つだけにする（片方を開くともう片方を閉じる）。
// 開いている間は履歴を隠す（style.css）。開き具合は覚えておき、ポップアップを開き直しても同じ形で出す。
// 覚えておけなくても（プライベートウィンドウなど）動きは変わらないので、失敗は無視する
const PANELS = ['auto', 'openBox'];
for (const id of PANELS) {
  const box = $<HTMLDetailsElement>(id);
  const key = `open:${id}`;
  box.addEventListener('toggle', () => {
    if (box.open) for (const other of PANELS) if (other !== id) $<HTMLDetailsElement>(other).open = false;
    try {
      localStorage.setItem(key, box.open ? '1' : '0');
    } catch {
      /* 覚えられなくてもよい */
    }
  });
}
try {
  const remembered = PANELS.find((id) => localStorage.getItem(`open:${id}`) === '1');
  if (remembered) $<HTMLDetailsElement>(remembered).open = true;
} catch {
  /* 覚えていない形で出す */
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
    $('result').textContent =
      '整理を始められませんでした（応答がありません）。拡張機能を再読み込みしてから、もう一度試してください。';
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
  openGo.disabled = !urls.length;
  $('openCount').textContent = urls.length || skipped ? `${urls.length} 件${skipped ? `・読み取れない行 ${skipped}` : ''}` : '';
}
openText.addEventListener('input', () => {
  $('openResult').textContent = '';
  renderOpenCount();
});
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
  if (r && !('error' in r)) {
    openText.value = '';
    renderOpenCount();
  }
  refreshStatus();
});

// 待ち行列の一時停止・再開・中止（background が storage を書き換え、その変化で表示が変わる）
button('queueToggle').addEventListener('click', () => {
  browser.runtime.sendMessage({ type: queuePaused ? 'queueResume' : 'queuePause' }).catch(() => {});
});
confirmTwice(button('queueClear'), () => {
  browser.runtime.sendMessage({ type: 'queueClear' }).catch(() => {});
});

// 履歴の書き込みは background が 1 本の列で行うので、消すのも background に頼む（storage を直接書かない）
confirmTwice(button('clear'), () => {
  browser.runtime.sendMessage({ type: 'clearLog' }).catch(() => {});
});

// ---- 設定の画面 ----
// 履歴の保存期間と、済みの記録の書き出し・読み込み・消去はタブで開く設定の画面にある
// （ファイルを選ぶ間にポップアップが閉じることがあり、ポップアップの高さにも収まらないため）
const openOptions = () => {
  browser.runtime.openOptionsPage().catch(() => {});
};
button('openOptions').addEventListener('click', openOptions);
button('moreSettings').addEventListener('click', openOptions);

init();
