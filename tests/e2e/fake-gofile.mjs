// E2E テスト用の作り物の Gofile ページ。本物と同じく、読み込んだあとにスクリプトで中身を描く。
// /d/<id> の id の頭で中身を変える。
// - Gone…: 不存在（タイトル "Content not found · Gofile"、見出し "This content does not exist"）
// - Busy…: 「Too many requests」だけのページ
// - Pw…:   パスワードの入力待ち（form[data-fm="password"]。入力ボタンで中身が出る）
// - Links…: Gofile のリンクとほかのリンクが並んだページ（右クリックの確認用）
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

export function fakeGofilePage(url) {
  const m = url.pathname.match(/^\/d\/([A-Za-z0-9]+)/);
  if (!m) return render('Gofile', '<h1>Gofile</h1>');
  const id = m[1];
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
