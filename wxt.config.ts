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
      'Gofile のページから JDownloader 2 へ送り、不存在・重複・ダウンロード済み（JD2 で落とし終えたもの）のタブを閉じます。Too many requests のタブは時間をおいて再読み込みし、URL の一覧は少しずつまとめて開きます。',
    // 120：content script の world: 'MAIN'（111）と、30 秒ごとのアラーム（未送信の自動の送り直し）
    minimum_chrome_version: '120',
    // declarativeNetRequestWithHostAccess：JD2 のローカル API へのリクエストから Origin を外す（JD2 が断るため）。
    // host_permissions のある 127.0.0.1 / localhost にだけ効き、インストールの時に警告は出ない
    permissions: ['storage', 'scripting', 'alarms', 'contextMenus', 'activeTab', 'declarativeNetRequestWithHostAccess'],
    // http://127.0.0.1/*・http://localhost/*：JD2 のローカル API（落とし終えたかを見る）
    // 127.0.0.1 / localhost は、JD2 の Click'n'Load（送る）にも使う
    host_permissions: ['https://gofile.io/*', 'https://www.gofile.io/*', 'http://127.0.0.1/*', 'http://localhost/*'],
    // ほかの PC の JD2 へ送る時だけ、設定の画面でその PC の分を頼む（入れた時には何も頼まない）
    optional_host_permissions: ['http://*/*', 'https://*/*'],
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
