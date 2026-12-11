// E2E テスト用の作り物の Gofile ページ。本物と同じく、読み込んだあとにスクリプトで中身を描く。
// /d/<id> の id の頭で中身を変える。
// - Gone…: 不存在（タイトル "Content not found · Gofile"、見出し "This content does not exist"）
// - Busy…: 「Too many requests」だけのページ
// - Pw…:   パスワードの入力待ち（form[data-fm="password"]。入力ボタンで中身が出る）
// - Links…: Gofile のリンクとほかのリンクが並んだページ（右クリックの確認用）
// - Fm…:   FileManager の作り物があるフォルダ（「JD2 へ送る」の確認用。下の renderFileManager）
// - それ以外: 普通のフォルダ（タイトル "<id> folder · Gofile"）
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

function render(title, body) {
  // 本物と同じく、最初は読み込み中のタイトルで出し、少しあとに描き替える
  return `<!doctype html><html><head><meta charset="utf-8"><title>Files · Gofile</title></head>
<body><main id="app"></main>
<script>
setTimeout(() => {
  document.title = ${JSON.stringify(title)};
  document.getElementById('app').innerHTML = ${JSON.stringify(body)};
  const go = document.getElementById('unlock');
  if (go) go.addEventListener('click', () => {
    document.title = 'Unlocked folder · Gofile';
    document.getElementById('app').innerHTML = '<h1>Unlocked folder</h1>';
  });
}, 150);
</script></body></html>`;
}

// Fm…: Gofile の FileManager と同じ形の作り物があるフォルダ（「JD2 へ送る」ツールバーの確認用）。
//   本物と同じく、コンストラクタが this.loadSeq = 0 を代入する（拡張機能はそこで捕まえる）。
//   中身はファイル 1 つ（f1）とサブフォルダ 1 つ（Sub111）。window.__fm で選択などを変えられる
function renderFileManager(id) {
  return `<!doctype html><html><head><meta charset="utf-8"><title>Files · Gofile</title></head>
<body><main id="app"></main>
<script>
class FileManager {
  constructor(root, contentId) {
    this.root = root;
    this.params = { contentId };
    this.state = { status: 'loading', selection: new Set(), folder: null, fileView: false };
    this.loadSeq = 0;
  }
}
setTimeout(() => {
  document.getElementById('app').innerHTML =
    '<h1>${esc(id)} folder</h1><div id="fm-root"><div id="fm-toolbar">tools</div></div>';
  const fm = new FileManager(document.getElementById('fm-root'), ${JSON.stringify(id)});
  fm.state.folder = {
    code: ${JSON.stringify(id)},
    id: 'uuid-${esc(id)}',
    children: { f1: { id: 'f1', type: 'file', name: 'a.bin' }, s1: { id: 's1', type: 'folder', code: 'Sub111' } },
  };
  fm.state.status = 'ready';
  window.__fm = fm;
  document.title = ${JSON.stringify(`${id} folder · Gofile`)};
}, 150);
</script></body></html>`;
}

// Gofile の画面部品（/js/ui/menu.js・popup.js・toast.js）の作り物。引数の形は本物と同じ（README の「Gofile への依存点」）
const MODULES = {
  '/js/ui/menu.js': `export function openMenu({ items }) {
  document.getElementById('fake-menu')?.remove();
  const box = document.createElement('div');
  box.id = 'fake-menu';
  for (const it of typeof items === 'function' ? items() : items) {
    if (it.type) continue;
    const b = document.createElement('button');
    b.textContent = it.label;
    b.disabled = !!it.disabled;
    b.onclick = () => { box.remove(); it.onClick?.(); };
    box.append(b);
  }
  document.body.append(box);
}`,
  '/js/ui/popup.js': `export const popup = {
  open({ title, content, actions = [] }) {
    const box = document.createElement('div');
    box.className = 'fake-popup';
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-label', title);
    box.innerHTML = '<h2></h2><div class="body"></div>';
    box.querySelector('h2').textContent = title;
    box.querySelector('.body').innerHTML = content;
    const handle = { close: () => box.remove() };
    for (const a of actions) {
      const b = document.createElement('button');
      b.textContent = a.label;
      b.onclick = () => { if (a.onClick?.(handle) !== false) handle.close(); };
      box.append(b);
    }
    document.body.append(box);
    return handle;
  },
};`,
  '/js/ui/toast.js': `export function toast(message, opts = {}) {
  const d = document.createElement('div');
  d.className = 'fake-toast';
  d.dataset.type = opts.type || '';
  d.textContent = message;
  document.body.append(d);
}`,
};

// 画面部品の JS。対象外なら null
export const fakeGofileModule = (url) => MODULES[url.pathname] ?? null;

export function fakeGofilePage(url) {
  const m = url.pathname.match(/^\/d\/([A-Za-z0-9]+)/);
  if (!m) return render('Gofile', '<h1>Gofile</h1>');
  const id = m[1];
  if (id.startsWith('Fm')) return renderFileManager(id);
  if (id.startsWith('Busy')) {
    return '<!doctype html><html><head><title>gofile.io</title></head><body>Too many requests</body></html>';
  }
  if (id.startsWith('Gone')) {
    return render('Content not found · Gofile', '<h1>This content does not exist</h1>');
  }
  if (id.startsWith('Pw')) {
    return render(
      'Files · Gofile',
      '<form data-fm="password" onsubmit="return false"><input type="password"><button id="unlock" type="button">OK</button></form>',
    );
  }
  if (id.startsWith('Links')) {
    return render(
      `${id} · Gofile`,
      [
        '<h1>Links</h1>',
        '<a href="https://gofile.io/d/Link1111">one</a>',
        '<a href="https://gofile.io/d/Link2222#file=abc-123">two</a>',
        '<a href="https://example.com/d/Other111">other</a>',
      ].join('\n'),
    );
  }
  return render(`${esc(id)} folder · Gofile`, `<h1>${esc(id)} folder</h1>`);
}
