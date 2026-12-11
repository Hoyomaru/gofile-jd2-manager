import { defineConfig } from 'wxt';

// manifest.json はビルドの時にここから作る（version は package.json から取る）。
// background・content script・ポップアップの設定は、それぞれ src/entrypoints/ のファイルに書いてある
export default defineConfig({
  srcDir: 'src',
  // アイコンなど、そのまま出力にコピーするファイル
  publicDir: 'src/public',
  // 自動 import は使わない（どこから来た関数かをファイルの中で見えるようにし、テストでもそのまま読み込めるように）
  imports: false,
  manifest: {
    name: 'Gofile Tab Cleaner',
    description:
      'Gofile の /d/<contentId> タブについて、不存在・重複・ダウンロード済み（gofile-jd2 で送り、JD2 で落とし終えたもの）のタブを閉じます。Too many requests のタブは時間をおいて再読み込みし、URL の一覧は少しずつまとめて開きます。',
    minimum_chrome_version: '102',
    // declarativeNetRequestWithHostAccess：JD2 のローカル API へのリクエストから Origin を外す（JD2 が断るため）。
    // host_permissions のある 127.0.0.1 / localhost にだけ効き、インストールの時に警告は出ない
    permissions: ['storage', 'scripting', 'alarms', 'contextMenus', 'activeTab', 'declarativeNetRequestWithHostAccess'],
    // http://127.0.0.1/*・http://localhost/*：JD2 のローカル API（落とし終えたかを見る）
    host_permissions: ['https://gofile.io/*', 'https://www.gofile.io/*', 'http://127.0.0.1/*', 'http://localhost/*'],
    icons: {
      16: 'icons/icon16.png',
      32: 'icons/icon32.png',
      48: 'icons/icon48.png',
      128: 'icons/icon128.png',
    },
    action: {
      default_title: 'Gofile Tab Cleaner',
      default_icon: { 16: 'icons/icon16.png', 32: 'icons/icon32.png' },
    },
  },
  zip: {
    artifactTemplate: '{{name}}-v{{version}}.zip',
  },
});
