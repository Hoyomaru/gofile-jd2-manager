// scripts/check-gofile.mjs の判定。Gofile のコードは使わず、要点だけを書いた小さな入力で確かめる（通信しない）。
// gofile-jd2 の test/check-gofile.test.mjs から移したもの。
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { checkGofile, scriptClasses, scriptIcons, cssHasClass, relativeImports, crawl } from '../scripts/check-gofile.mjs';

// 今の GoFile と同じ形の、最小限のモジュール
const goodModules = () =>
  new Map([
    [
      '/js/ui/menu.js',
      `export function openMenu({ anchor, items }) { if (item.type === 'label') {} if (item.type === 'separator') {} }`,
    ],
    [
      '/js/ui/popup.js',
      `function open(o) { const layer = pushLayer({}); const handle = { root, close }; const keepOpen = action.onClick?.(handle) === false; }\nexport const popup = { open, closeAll };`,
    ],
    ['/js/ui/toast.js', `export function toast(input, options = {}) { const t = { success: 1, warning: 2, error: 3 }; }`],
    [
      '/js/files/manager.js',
      `export class FileManager {
  constructor({ root, params }) {
    this.root = root;
    this.params = params;
    this.destroyed = false;
    this.state = {
      status: 'loading',
      gate: null,
      folderId: null,
      folder: null,
      fileView: false,
      items: [],
      selection: new Set(),
    };
    this.loadSeq = 0;
  }
  load() { this.state.status = 'ready'; Object.values(data.children ?? {}); if (data.password === true) {} }
  async unlockFolder(p) { rememberFolderPassword([this.params.contentId, this.state.gate?.contentId], h); }
}`,
    ],
    [
      '/js/core/router.js',
      `class Router { start() { window.addEventListener('popstate', this.#onPopState); }
  #onPopState = () => {
    if (consumeBackForLayer()) return;
    this.#render(location.pathname, { scroll: false });
  };
}`,
    ],
    [
      '/js/pages/files.js',
      `return { onMount(outlet, ctx) {
      manager = new FileManager({ root: $('#fm-root', outlet), params: ctx.params });
      manager.mount();
    } };`,
    ],
    [
      '/js/files/templates.js',
      `'<div id="fm-root"></div><div id="fm-toolbar"></div><form data-fm="password"><input type="password" name="password"></form>'`,
    ],
  ]);

const userscript = `
  b.className = withText ? 'btn-secondary flex' : 'icon-btn';
  x = \`<button class="w-full \${on ? 'text-sky-400' : 'text-slate-300'}">\`;
  bar.classList.add('mx-auto', 'max-w-3xl');
  openMenu({ items: [{ label: 'a', icon: 'folder-tree' }, { label: 'b', icon: 'link-2' }] });
`;
const css = '.btn-secondary{}.flex{}.icon-btn{}.w-full{}.text-sky-400{}.text-slate-300{}.mx-auto{}.max-w-3xl{}';
const icons = 'var xr={FolderTree:oe,Link2:He,X:Qt};';

const failed = (rows) => rows.filter((r) => !r.ok).map((r) => r.name);

test('今の GoFile と同じ形ならすべて ✔', () => {
  const rows = checkGofile({ modules: goodModules(), css, icons, userscript });
  assert.deepEqual(failed(rows), []);
});

test('popup が onClick に handle を渡さなくなったら ✖（前に送ったものの確認から下のポップアップを閉じられない）', () => {
  const modules = goodModules();
  modules.set('/js/ui/popup.js', modules.get('/js/ui/popup.js').replace('onClick?.(handle)', 'onClick?.()'));
  const rows = checkGofile({ modules, css, icons, userscript });
  assert.deepEqual(failed(rows), ['popup を重ねて開け、onClick に handle（close を持つ）を渡す']);
});

test('loadSeq がクラスフィールドになったら ✖（セッターで捕まえられない）', () => {
  const modules = goodModules();
  modules.set(
    '/js/files/manager.js',
    modules.get('/js/files/manager.js').replace('export class FileManager {', 'export class FileManager {\n  loadSeq = 0;'),
  );
  const rows = checkGofile({ modules, css, icons, userscript });
  assert.deepEqual(failed(rows), ['コンストラクタで this.loadSeq = 0 を代入（捕捉に使う）']);
});

test('画面部品の export の名前が変わったら ✖', () => {
  const modules = goodModules();
  modules.set('/js/ui/menu.js', `export function showMenu() { 'label'; 'separator'; }`);
  assert.deepEqual(failed(checkGofile({ modules, css, icons, userscript })), ['/js/ui/menu.js の openMenu']);
});

test('state の項目が減ったら、どれが無いかを出す', () => {
  const modules = goodModules();
  modules.set('/js/files/manager.js', modules.get('/js/files/manager.js').replace('      selection: new Set(),\n', ''));
  const rows = checkGofile({ modules, css, icons, userscript });
  const row = rows.find((r) => r.name.startsWith('state の項目'));
  assert.equal(row.ok, false);
  assert.match(row.detail, /selection/);
});

test('#fm-toolbar やパスワード入力欄が無くなったら ✖', () => {
  const modules = goodModules();
  modules.set('/js/files/templates.js', `'<div id="fm-root"></div>'`);
  assert.deepEqual(failed(checkGofile({ modules, css, icons, userscript })), [
    '#fm-toolbar',
    'パスワード入力欄（form[data-fm="password"] の password 欄）',
  ]);
});

test('GoFile の CSS に無いクラスと、同梱の lucide に無いアイコンを挙げる', () => {
  const rows = checkGofile({
    modules: goodModules(),
    css: css.replace('.max-w-3xl{}', ''),
    icons: 'var xr={FolderTree:oe};',
    userscript,
  });
  assert.match(rows.find((r) => r.name.startsWith('CSS のクラス')).detail, /max-w-3xl/);
  assert.match(rows.find((r) => r.name.startsWith('メニューのアイコン')).detail, /link-2/);
});

test('cssHasClass は Tailwind の書き方を読み、前方一致では当てない', () => {
  const sheet = '.hover\\:bg-white\\/5:hover{}.border-sky-500\\/70{}.flex-1{}';
  assert.equal(cssHasClass(sheet, 'hover:bg-white/5'), true);
  assert.equal(cssHasClass(sheet, 'border-sky-500/70'), true);
  assert.equal(cssHasClass(sheet, 'border-sky-500'), false, '.border-sky-500/70 は border-sky-500 ではない');
  assert.equal(cssHasClass(sheet, 'flex'), false, '.flex-1 は flex ではない');
});

test('ユーザースクリプトからクラスとアイコンを取り出す（式の中は引用符の中だけ）', () => {
  assert.deepEqual([...scriptClasses(userscript)].sort(), [
    'btn-secondary',
    'flex',
    'icon-btn',
    'max-w-3xl',
    'mx-auto',
    'text-sky-400',
    'text-slate-300',
    'w-full',
  ]);
  assert.deepEqual([...scriptIcons(userscript)], ['folder-tree', 'link-2']);
});

test('相対の import（静的・動的）をたどってモジュールを集める', async () => {
  assert.deepEqual(
    relativeImports(
      `import { a } from './a.js';\nimport './b.js';\nconst c = () => import('../c.js');\nimport x from 'https://cdn/x.js';`,
    ),
    ['./a.js', './b.js', '../c.js'],
  );
  const site = {
    '/js/app.js': `import { r } from './pages/index.js';`,
    '/js/pages/index.js': `const files = () => import('./files.js');`,
    '/js/pages/files.js': `import { FileManager } from '../files/manager.js';`,
    '/js/files/manager.js': `export class FileManager {}`,
  };
  const modules = await crawl(async (p) => site[p] ?? null, ['/js/app.js']);
  assert.deepEqual([...modules.keys()], ['/js/app.js', '/js/pages/index.js', '/js/pages/files.js', '/js/files/manager.js']);
});

test('ルーターが popstate で描き直さなくなったら ✖（捕まえ損ねたときに作り直させられない）', () => {
  const modules = goodModules();
  modules.set(
    '/js/core/router.js',
    modules.get('/js/core/router.js').replace('this.#render(location.pathname', 'this.#restore(location.pathname'),
  );
  assert.deepEqual(failed(checkGofile({ modules, css, icons, userscript })), [
    'popstate で今のページを描き直し、FileManager を作り直す（捕まえ損ねたときに使う）',
  ]);
});
