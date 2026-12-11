// Gofile の依存点の点検（gofile-jd2 の tools/check-gofile.mjs から移したもの）。
//   gofile.io の公開 JS・CSS を読み（GET だけ。書き込みはしない）、「JD2 へ送る」ツールバー（src/page/）が頼っている
//   Gofile の部品がまだあるかを 1 つずつ確かめる。README の「Gofile への依存点」の表と対応する。
//   Gofile の更新で壊れたことを、利用者が気づく前に知るためのもの。
//
//   node scripts/check-gofile.mjs      … ✔ / ✖ の一覧を出し、✖ があれば終了コード 1
//
//   判定（checkGofile）は取ってきた文字列だけを見る純粋な関数にしてあり、tests/check-gofile.test.mjs で確かめる。
//   userscript という引数の名前は移す前のまま（ページの中の画面のソース。クラスとアイコンを取り出す）。
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

export const ORIGIN = 'https://gofile.io';
const UA = 'Mozilla/5.0 (compatible; gofile-tab-cleaner-check)';
const MAX_MODULES = 400;

// ---------------------------------------------------------------------------
// ユーザースクリプトから、GoFile に頼っているものを取り出す
// ---------------------------------------------------------------------------

// HTML の class="…"、className = …、classList.add(…) に書いた CSS のクラス。
//   class="… ${cond ? 'a' : 'b'}" のような式の中は、引用符の中の文字列だけをクラスとみなす。
export function scriptClasses(src) {
  const out = new Set();
  const add = (text) => {
    for (const c of text.split(/\s+/).filter(Boolean)) out.add(c);
  };
  const quoted = (text) => [...text.matchAll(/'([^']*)'/g)].map((m) => m[1]).join(' ');
  for (const m of src.matchAll(/\bclass="([^"]*)"/g)) add(m[1].replace(/\$\{([^}]*)\}/g, (_, expr) => ` ${quoted(expr)} `));
  for (const m of src.matchAll(/\.className\s*=\s*([^;\n]+)/g)) add(quoted(m[1]));
  for (const m of src.matchAll(/classList\.add\(([^)]*)\)/g)) add(quoted(m[1]));
  return out;
}

// openMenu の項目に書いたアイコンの名前（lucide の名前。例 'folder-tree'）
export const scriptIcons = (src) => new Set([...src.matchAll(/\bicon:\s*'([a-z0-9-]+)'/g)].map((m) => m[1]));

// ---------------------------------------------------------------------------
// GoFile の JS を集める
// ---------------------------------------------------------------------------

// 相対の import（静的・動的）の指定子
export const relativeImports = (src) =>
  [...src.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)['"](\.{1,2}\/[^'"]+)['"]/g)].map((m) => m[1]);

// entry から相対の import をたどって、/js/ の下のモジュールを集める。Map<パス, ソース>
export async function crawl(fetchText, entries) {
  const modules = new Map();
  const queue = [...entries];
  while (queue.length && modules.size < MAX_MODULES) {
    const path = queue.shift();
    if (modules.has(path)) continue;
    const src = await fetchText(path);
    modules.set(path, src ?? '');
    if (!src) continue;
    for (const spec of relativeImports(src)) {
      const next = new URL(spec, ORIGIN + path).pathname;
      if (!modules.has(next)) queue.push(next);
    }
  }
  return modules;
}

// ---------------------------------------------------------------------------
// 判定
// ---------------------------------------------------------------------------

const exportsName = (src, name) =>
  new RegExp(
    `export\\s+(?:async\\s+)?function\\s+${name}\\b|export\\s+(?:const|let|var)\\s+${name}\\b|export\\s*\\{[^}]*\\b${name}\\b`,
  ).test(src ?? '');

// Tailwind の書き方で、CSS にそのクラスのセレクタがあるか（.flex が .flex-1 に当たらないよう、直後も見る）
export function cssHasClass(css, cls) {
  const escaped = cls.replace(/[^A-Za-z0-9_-]/g, (c) => `\\\\\\${c}`);
  return new RegExp(`\\.${escaped}(?![A-Za-z0-9_\\\\-])`).test(css);
}

const pascal = (name) => name.replace(/(^|-)([a-z0-9])/g, (_, _d, c) => c.toUpperCase());

/**
 * @param {object} p
 * @param {Map<string,string>} p.modules  GoFile の JS（パス → ソース）
 * @param {string} p.css     GoFile の CSS（すべてつないだもの）
 * @param {string} p.icons   lucide のアイコンの束（GoFile が同梱しているもの）
 * @param {string} p.userscript  ページの中の画面（src/page/jd2-page.ts）のソース
 * @returns {{ name: string, ok: boolean, detail: string }[]}
 */
export function checkGofile({ modules, css, icons, userscript }) {
  const rows = [];
  const row = (name, ok, detail) => rows.push({ name, ok: !!ok, detail });
  const all = [...modules.values()].join('\n');
  const mod = (path) => modules.get(path) ?? '';

  // 画面部品（/js/ui/*.js）
  const menu = mod('/js/ui/menu.js');
  const popup = mod('/js/ui/popup.js');
  const toast = mod('/js/ui/toast.js');
  row('/js/ui/menu.js の openMenu', exportsName(menu, 'openMenu'), menu ? 'export を探した' : '読めない');
  row(
    '/js/ui/popup.js の popup（open）',
    exportsName(popup, 'popup') && /\bopen\b/.test(popup),
    popup ? 'export を探した' : '読めない',
  );
  row('/js/ui/toast.js の toast', exportsName(toast, 'toast'), toast ? 'export を探した' : '読めない');
  row('popup の onClick が false を返すと閉じない', /onClick\?\.\([^)]*\)\s*===\s*false/.test(popup), 'onClick?.(…) === false');
  // 前に送ったものの確認を、URL 指定などのポップアップの上に重ねて出し、送ったら下のポップアップを handle.close() で閉じる
  row(
    'popup を重ねて開け、onClick に handle（close を持つ）を渡す',
    /pushLayer\(/.test(popup) && /onClick\?\.\(\s*handle\s*\)/.test(popup) && /const handle = \{[\s\S]*?\bclose\b/.test(popup),
    'pushLayer(…)・onClick?.(handle)・handle.close',
  );
  row("openMenu の項目の種類 'label'・'separator'", /'label'/.test(menu) && /'separator'/.test(menu), '');
  row(
    'toast の type（success / warning / error）',
    ['success', 'warning', 'error'].every((t) => toast.includes(t)),
    '',
  );

  // FileManager
  const fmEntry = [...modules].find(([, src]) => /\bclass\s+FileManager\b/.test(src));
  const fm = fmEntry?.[1] ?? '';
  row('FileManager のクラス', !!fmEntry, fmEntry ? fmEntry[0] : 'class FileManager が見つからない');
  if (fmEntry) {
    row(
      'コンストラクタで this.loadSeq = 0 を代入（捕捉に使う）',
      /this\.loadSeq\s*=\s*0\b/.test(fm) && !/^\s*loadSeq\s*=/m.test(fm),
      /^\s*loadSeq\s*=/m.test(fm) ? 'クラスフィールドになっている（セッターを通らない）' : '',
    );
    const state = fm.match(/this\.state\s*=\s*\{([\s\S]*?)\n\s*\};/)?.[1] ?? '';
    const missing = ['status', 'gate', 'folderId', 'folder', 'fileView', 'items', 'selection'].filter(
      (k) => !new RegExp(`^\\s*${k}\\s*:`, 'm').test(state),
    );
    row(
      'state の項目（status・gate・folderId・folder・fileView・items・selection）',
      state && !missing.length,
      missing.length ? `ない: ${missing.join(', ')}` : '',
    );
    row('state.selection が Set', /selection\s*:\s*new\s+Set\b/.test(state), '');
    row("state.status = 'ready'", /state\.status\s*=\s*'ready'/.test(fm), '');
    row(
      'this.root・this.params・this.destroyed',
      ['root', 'params', 'destroyed'].every((k) => new RegExp(`this\\.${k}\\s*=`).test(fm)),
      '',
    );
    row('params.contentId', /params\.contentId/.test(fm), '');
    row('folder.children（一覧の項目）', /\.children\b/.test(fm), '');
    row('folder.password === true（パスワード付きの印）', /\.password\s*===\s*true/.test(fm), '');
    row(
      'パスワードを params.contentId と gate.contentId で覚える',
      /params\.contentId[^\n]*gate\??\.contentId/.test(fm),
      'unlockFolder',
    );
  }

  // 捕まえ損ねたときの作り直し（gofile.recapture）: ルーターが popstate で今のページを描き直し、
  //   ファイルのページの onMount が FileManager を new し直すこと
  const router = [...modules.values()].find((src) => /addEventListener\(\s*'popstate'/.test(src)) ?? '';
  row(
    'popstate で今のページを描き直し、FileManager を作り直す（捕まえ損ねたときに使う）',
    /#onPopState\s*=[\s\S]{0,400}?#render\(\s*location\.pathname/.test(router) &&
      /onMount\([^)]*\)\s*\{[^}]*new\s+FileManager\(/.test(all),
    router ? '' : "addEventListener('popstate' が見つからない",
  );

  // DOM
  row('#fm-root', /id=["']fm-root["']/.test(all), '');
  row('#fm-toolbar', /id=["']fm-toolbar["']/.test(all), '');
  const pwForm = all.match(/<form[^>]*data-fm="password"[\s\S]{0,600}?<\/form>/)?.[0] ?? '';
  row(
    'パスワード入力欄（form[data-fm="password"] の password 欄）',
    /name="password"/.test(pwForm),
    pwForm ? '' : 'form[data-fm="password"] が見つからない',
  );

  // CSS のクラス
  const classes = [...scriptClasses(userscript)];
  const noClass = classes.filter((c) => !cssHasClass(css, c));
  row(
    `CSS のクラス（${classes.length} 個）`,
    css && !noClass.length,
    noClass.length ? `GoFile の CSS に無い: ${noClass.join(' ')}` : '',
  );

  // メニューのアイコン
  const iconNames = [...scriptIcons(userscript)];
  const noIcon = iconNames.filter((n) => !new RegExp(`[{,]${pascal(n)}:`).test(icons));
  row(
    `メニューのアイコン（${iconNames.length} 個）`,
    icons && !noIcon.length,
    noIcon.length ? `GoFile の lucide に無い: ${noIcon.join(' ')}` : '',
  );

  return rows;
}

// ---------------------------------------------------------------------------
// 実行
// ---------------------------------------------------------------------------
async function fetchText(path) {
  const res = await fetch(ORIGIN + path, { headers: { 'User-Agent': UA } });
  if (!res.ok) return null;
  return res.text();
}

async function main() {
  const userscript = fs.readFileSync(new URL('../src/page/jd2-page.ts', import.meta.url), 'utf8');
  const html = (await fetchText('/')) ?? '';
  const scripts = [...html.matchAll(/<script[^>]*\bsrc="([^"]+)"/g)].map((m) => new URL(m[1], ORIGIN).pathname);
  const sheets = [...html.matchAll(/<link[^>]*rel="stylesheet"[^>]*href="([^"]+)"|<link[^>]*href="([^"]+\.css[^"]*)"/g)].map(
    (m) => new URL(m[1] ?? m[2], ORIGIN).pathname,
  );

  const entries = [
    ...new Set([
      ...scripts.filter((p) => p.startsWith('/js/')),
      '/js/app.js',
      '/js/ui/menu.js',
      '/js/ui/popup.js',
      '/js/ui/toast.js',
    ]),
  ];
  const modules = await crawl(fetchText, entries);
  const css = (await Promise.all([...new Set(sheets)].map(fetchText))).join('\n');
  const iconPath = scripts.find((p) => /lucide/i.test(p)) ?? '/assets/vendor/lucide.min.js';
  const icons = (await fetchText(iconPath)) ?? '';

  const rows = checkGofile({ modules, css, icons, userscript });
  const ng = rows.filter((r) => !r.ok);
  const lines = rows.map((r) => `${r.ok ? '✔' : '✖'} ${r.name}${r.detail ? `: ${r.detail}` : ''}`);
  console.log(`GoFile の依存点（${new Date().toISOString()}、モジュール ${modules.size} 個・CSS ${css.length} 文字を読んだ）`);
  console.log(lines.join('\n'));
  if (process.env.GITHUB_STEP_SUMMARY) {
    const md = [
      '## GoFile の依存点',
      '',
      '| | 項目 | 詳細 |',
      '|---|---|---|',
      ...rows.map((r) => `| ${r.ok ? '✔' : '✖'} | ${r.name} | ${r.detail} |`),
    ];
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${md.join('\n')}\n`);
  }
  if (ng.length) {
    console.error(
      `\n✖ が ${ng.length} つあります。README の「Gofile への依存点」を見て、src/page/gofile-fm.ts の gofile オブジェクトなどを直してください。`,
    );
    process.exitCode = 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  main().catch((e) => {
    console.error(e);
    process.exitCode = 2;
  });
}
