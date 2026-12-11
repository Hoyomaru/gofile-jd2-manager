// ビルドした manifest.json（.output/chrome-mv3）を確かめる。CI で npm run build のあとに動かす。
// - 書いてあるファイルが出力にあるか（手動整理で注入する probe.js、設定の画面も）
// - version の形
// - v で始まるタグの時は、タグと version がそろっているか
// - 権限が増えていないか（増やす時は、README の「必要な権限」と一緒にここも直す）
import fs from 'node:fs';
import path from 'node:path';

const dir = process.argv[2] || '.output/chrome-mv3';
const fail = (msg) => {
  console.error(msg);
  process.exit(1);
};
const m = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));

const files = [
  m.background?.service_worker,
  m.action?.default_popup,
  m.options_ui?.page,
  ...(m.content_scripts || []).flatMap((c) => [...(c.js || []), ...(c.css || [])]),
  ...Object.values(m.icons || {}),
  ...Object.values(m.action?.default_icon || {}),
  'probe.js',
].filter(Boolean);
if (!m.options_ui?.page || !m.options_ui.open_in_tab) fail('設定の画面（options_ui、タブで開く）がありません');
const missing = files.filter((f) => !fs.existsSync(path.join(dir, f)));
if (missing.length) fail(`manifest.json にあるのに見つからないファイル: ${missing.join(', ')}`);

if (!/^\d+(\.\d+){0,3}$/.test(m.version)) fail(`manifest.json の version の形が正しくありません: ${m.version}`);
const ref = process.env.GITHUB_REF_TYPE === 'tag' ? process.env.GITHUB_REF_NAME : null;
if (ref && ref !== `v${m.version}`) fail(`タグ ${ref} と manifest.json の版 v${m.version} が違います`);

const same = (a, b) => JSON.stringify([...(a || [])].sort()) === JSON.stringify([...b].sort());
// declarativeNetRequestWithHostAccess と 127.0.0.1・localhost：JD2 のローカル API（落とし終えたかを見る）
if (!same(m.permissions, ['storage', 'scripting', 'alarms', 'contextMenus', 'activeTab', 'declarativeNetRequestWithHostAccess']))
  fail(`permissions が変わっています: ${m.permissions}`);
if (!same(m.host_permissions, ['https://gofile.io/*', 'https://www.gofile.io/*', 'http://127.0.0.1/*', 'http://localhost/*']))
  fail(`host_permissions が変わっています: ${m.host_permissions}`);
// ほかの PC の JD2 へ送る時だけ、設定の画面でその PC の分を頼む
if (!same(m.optional_host_permissions, ['http://*/*', 'https://*/*']))
  fail(`optional_host_permissions が変わっています: ${m.optional_host_permissions}`);
// JD2 へ送る画面（MAIN world）とブリッジ（ISOLATED world）。どちらも document_start で、ブリッジが先
const scripts = (m.content_scripts || []).map((c) => `${c.js?.[0]}:${c.run_at}:${c.world ?? 'ISOLATED'}`);
const bridge = scripts.indexOf('content-scripts/jd2-bridge.js:document_start:ISOLATED');
const page = scripts.indexOf('content-scripts/jd2-page.js:document_start:MAIN');
if (bridge < 0 || page < 0 || bridge > page) fail(`JD2 へ送る content script の形が違います: ${scripts.join(', ')}`);

console.log(`manifest.json ok: v${m.version}（ファイル ${files.length} 個）`);
