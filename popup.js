import './common.js'; // globalThis.gofile と globalThis.tabCleaner を用意する

const { contentIdFromUrl, nameFromTitle, parseGofileList } = globalThis.gofile;
const { DEFAULTS, RETRY_MAX, withinRetention } = globalThis.tabCleaner;
const SWITCHES = ['autoNotFound', 'autoDedupe', 'autoRetry', 'autoDone'];
const REASON = { notFound: '不存在', duplicate: '重複', done: '済み' };
// 理由ごとの札の色（共通の状態色。不存在は注意、重複・済みは目立たせない）
const REASON_TONE = { notFound: 'warn', duplicate: '', done: '' };
const REOPEN_ICON =
  '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M13 8a5 5 0 1 1-1.6-3.7"/><path d="M13 2.5v3h-3"/></svg>';
const $ = (id) => document.getElementById(id);

let filter = 'all';
let log = [];
let retentionDays = DEFAULTS.retentionDays;

// 削除処理（1時間ごと）を待たずに、期限切れは表示から外す
const setLog = (entries) => {
  log = withinRetention(entries, retentionDays);
};

// ---- 時刻表示 ----
function relTime(at) {
  const s = Math.floor((Date.now() - at) / 1000);
  if (s < 60) return 'たった今';
  if (s < 3600) return `${Math.floor(s / 60)}分前`;
  if (s < 86400) return `${Math.floor(s / 3600)}時間前`;
  if (s < 86400 * 7) return `${Math.floor(s / 86400)}日前`;
  return new Date(at).toLocaleDateString();
}

// ---- 現在の状況 ----
async function refreshStatus() {
  const st = await chrome.runtime.sendMessage({ type: 'status' }).catch(() => null);
  if (!st) return;
  $('statTotal').textContent = st.total;
  $('statDup').textContent = st.duplicates;
  $('statSleep').textContent = st.sleeping;
  $('statDup').parentElement.classList.toggle('warn', st.duplicates > 0);
  $('statRetry').textContent = st.retrying;
  $('doneDesc').textContent = `${st.doneCount} 件。消すと、前に送ったものも閉じなくなります`;
  $('clearDone').disabled = !st.doneCount;
  const again = $('retryGaveUp');
  again.hidden = !st.gaveUp;
  again.textContent = `再試行を中止した ${st.gaveUp} タブをもう一度試す`;
  passwordTabs = st.passwordTabs || [];
  const pw = $('gotoPassword');
  pw.hidden = !passwordTabs.length;
  pw.textContent = passwordTabs.length > 1
    ? `パスワード待ちの ${passwordTabs.length} タブへ順に移る`
    : 'パスワード待ちのタブへ移る';
  showProgress(st.scan);
  showReopen(st.reopen ?? null);
}

function showProgress(scan) {
  $('scan').disabled = !!scan;
  $('scan').textContent = scan ? '整理中…' : '今すぐ全タブを整理';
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

function showResult(r) {
  if (!r) { $('result').textContent = ''; return; }
  if (r.error) {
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
const displayName = (e) => nameFromTitle(e.title);

function renderLog() {
  const counts = { all: log.length, notFound: 0, duplicate: 0, done: 0 };
  for (const e of log) counts[e.reason] = (counts[e.reason] || 0) + 1;
  $('cntAll').textContent = counts.all;
  $('cntNotFound').textContent = counts.notFound;
  $('cntDuplicate').textContent = counts.duplicate;
  $('cntDone').textContent = counts.done;

  const items = visibleEntries();
  $('clear').disabled = !log.length;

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
    meta.textContent = name ? `${id} · ${relTime(e.at)}` : relTime(e.at);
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

// 開き直している間は、終わるまで「すべて開く」と ↻ を押せなくし、進み具合を表示する
// （background は開き直しを1つずつしか受け付けない）
let reopenState = null; // { done, total } | null
function showReopen(state) {
  reopenState = state;
  const all = $('reopenAll');
  all.disabled = !!state || !visibleEntries().length;
  all.textContent = state && state.total > 1 ? `開いています… ${state.done} / ${state.total}` : 'すべて開く';
  for (const b of document.querySelectorAll('#log .reopen')) b.disabled = !!state;
  $('openGo').disabled = !!state || !parseGofileList($('openText').value).urls.length;
}

// 開き直す。実際の処理は background が行う（まとめて開く時は間隔をあけるので、
// ポップアップを閉じても最後まで開けるように）。
const reopen = (entries, focus) =>
  chrome.runtime.sendMessage({ type: 'reopen', entries, focus }).catch(() => {});

// ---- 自動処理の1行まとめ（たたんだ時に見える） ----
const SWITCH_LABELS = { autoNotFound: '不存在', autoDedupe: '重複', autoRetry: '再試行', autoDone: '済み' };
function renderAutoSummary() {
  const on = SWITCHES.filter((k) => $(k).checked).map((k) => SWITCH_LABELS[k]);
  const days = retentionDays > 0 ? `履歴 ${retentionDays}日` : '履歴 無期限';
  $('autoSummary').textContent = `${on.length ? on.join('・') + ' オン' : 'すべてオフ'} ・ ${days}`;
}

// ---- 2回押して確定するボタン（共通の決まりごと） ----
// 1回目でボタンの文字が data-confirm に変わり、4秒以内にもう一度押すと実行する
function confirmTwice(button, action) {
  const label = button.textContent;
  let timer = null;
  const reset = () => {
    clearTimeout(timer);
    timer = null;
    button.textContent = label;
    button.classList.remove('armed');
  };
  button.addEventListener('click', () => {
    if (timer) { reset(); action(); return; }
    button.textContent = button.dataset.confirm;
    button.classList.add('armed');
    timer = setTimeout(reset, 4000);
  });
  button.addEventListener('blur', () => { if (timer) reset(); });
}

// ---- 初期化 ----
async function init() {
  // 回数は common.js の RETRY_MAX に合わせる（HTML の文は読み込み前の仮の表示）
  $('retryDesc').textContent = `間隔をあけて最大${RETRY_MAX}回まで。タブは閉じません`;
  const s = await chrome.storage.sync.get(DEFAULTS);
  for (const key of SWITCHES) {
    $(key).checked = s[key];
    $(key).addEventListener('change', (e) => {
      chrome.storage.sync.set({ [key]: e.target.checked });
      renderAutoSummary();
    });
  }
  retentionDays = Number(s.retentionDays);
  $('retentionDays').value = String(retentionDays);
  renderAutoSummary();
  $('retentionDays').addEventListener('change', async (e) => {
    retentionDays = Number(e.target.value);
    renderAutoSummary();
    await chrome.storage.sync.set({ retentionDays }); // background が期限切れを削除する
    const d = await chrome.storage.local.get('log');
    setLog(d.log || []);
    renderLog();
  });

  const data = await chrome.storage.local.get(['log', 'lastScan']);
  setLog(data.log || []);
  renderLog();
  showResult(data.lastScan);
  refreshStatus();

  // 自動クローズや整理で履歴が変わった時、再試行の状況が変わった時に表示を更新
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'session' && (changes.retry || changes.password)) { refreshStatus(); return; }
    if (area !== 'local') return;
    if (changes.log) { setLog(changes.log.newValue || []); renderLog(); refreshStatus(); }
    if (changes.lastScan) showResult(changes.lastScan.newValue);
    if (changes.done) refreshStatus();
  });

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.type === 'progress') { showProgress(msg.scan); if (!msg.scan) refreshStatus(); }
    if (msg?.type === 'reopenProgress') showReopen(msg.reopen);
  });

  // 「○分前」の表示を更新
  setInterval(() => { setLog(log); renderLog(); chrome.storage.local.get('lastScan').then((d) => showResult(d.lastScan)); }, 30_000);
}

document.querySelectorAll('.chip').forEach((chip) => {
  chip.addEventListener('click', () => {
    filter = chip.dataset.filter;
    document.querySelectorAll('.chip').forEach((c) => {
      c.classList.toggle('active', c === chip);
      c.setAttribute('aria-pressed', String(c === chip));
    });
    renderLog();
  });
});

$('scan').addEventListener('click', async () => {
  showProgress({ done: 0, total: 0 });
  // background はすぐに応答する。進捗は progress メッセージ、結果は lastScan の変化で届く
  const r = await chrome.runtime.sendMessage({ type: 'scanAll' }).catch(() => null);
  if (!r) {
    showProgress(null);
    $('result').textContent = '整理を始められませんでした（応答がありません）。拡張機能を再読み込みしてから、もう一度試してください。';
    return;
  }
  refreshStatus();
});

// 再試行を中止したタブの回数を数え直して、間隔をあけて再読み込みしてもらう。
// 押すとすぐに中止の印が消えるので、ボタンは storage の変化で隠れる
$('retryGaveUp').addEventListener('click', async () => {
  const btn = $('retryGaveUp');
  btn.disabled = true;
  await chrome.runtime.sendMessage({ type: 'retryGaveUp' }).catch(() => null);
  btn.disabled = false;
  refreshStatus();
});

$('reopenAll').addEventListener('click', () => reopen(visibleEntries(), false));

// パスワード待ちのタブへ移る。押すたびに次のタブへ（ポップアップは開いたまま）
let passwordTabs = [];
let passwordIndex = 0;
$('gotoPassword').addEventListener('click', () => {
  if (!passwordTabs.length) return;
  const tabId = passwordTabs[passwordIndex++ % passwordTabs.length];
  chrome.runtime.sendMessage({ type: 'focusTab', tabId }).catch(() => {});
});

// ---- URL をまとめて開く ----
// OPEN_CONFIRM 件を超える時は、2 回押して確定する（1 回目で件数を見せる）
const OPEN_CONFIRM = 30;
let openArmed = null;
function disarmOpen() {
  clearTimeout(openArmed);
  openArmed = null;
  $('openGo').classList.remove('armed');
  $('openGo').textContent = '開く';
}
function renderOpenCount() {
  disarmOpen();
  const { urls, skipped } = parseGofileList($('openText').value);
  $('openGo').disabled = !urls.length || !!reopenState;
  $('openCount').textContent = urls.length || skipped
    ? `${urls.length} 件${skipped ? `・読み取れない行 ${skipped}` : ''}`
    : '';
}
function showOpenResult(r) {
  if (!r) { $('openResult').textContent = '開けませんでした（応答がありません）。拡張機能を再読み込みしてから、もう一度試してください。'; return; }
  if (r.busy) { $('openResult').textContent = 'ほかのタブを開いている途中です。終わってからもう一度押してください。'; return; }
  if (r.error) { $('openResult').textContent = `開けませんでした（${r.error}）。`; return; }
  const skip = [
    r.skipped.open && `開いている ${r.skipped.open}`,
    r.skipped.notFound && `不存在 ${r.skipped.notFound}`,
    r.skipped.done && `済み ${r.skipped.done}`,
  ].filter(Boolean);
  let text = r.opened ? `${r.opened} 件を順に開きます` : '開くものはありませんでした';
  if (skip.length) text += `。飛ばした分：${skip.join('・')}`;
  if (r.unreadable) text += `。読み取れなかった行 ${r.unreadable} 件`;
  $('openResult').textContent = text;
}
$('openText').addEventListener('input', () => { $('openResult').textContent = ''; renderOpenCount(); });
$('openGo').addEventListener('click', async () => {
  const text = $('openText').value;
  const n = parseGofileList(text).urls.length;
  if (n > OPEN_CONFIRM && !openArmed) {
    $('openGo').textContent = `もう一度押すと ${n} 件開きます`;
    $('openGo').classList.add('armed');
    openArmed = setTimeout(disarmOpen, 4000);
    return;
  }
  disarmOpen();
  const r = await chrome.runtime.sendMessage({ type: 'openList', text }).catch(() => null);
  showOpenResult(r);
  if (r && !r.busy && !r.error) { $('openText').value = ''; renderOpenCount(); }
});

// 履歴の書き込みは background が 1 本の列で行うので、消すのも background に頼む（storage を直接書かない）
confirmTwice($('clear'), () => chrome.runtime.sendMessage({ type: 'clearLog' }).catch(() => {}));
confirmTwice($('clearDone'), () => chrome.runtime.sendMessage({ type: 'clearDone' }).then(refreshStatus).catch(() => {}));

init();
