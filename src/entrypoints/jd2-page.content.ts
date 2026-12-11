// Gofile のページの中（MAIN world）に「JD2 へ送る」ツールバーを出す。中身は src/page/jd2-page.ts。
// Gofile の FileManager をページのスクリプトより先に捕まえるため、document_start で動かす。
// MAIN world では chrome API を使えないので、送る・記録を読むなどはブリッジ（jd2-bridge.content.ts）に頼む。
import { defineContentScript } from 'wxt/utils/define-content-script';
import { startJd2Page } from '@/page/jd2-page';

export default defineContentScript({
  matches: ['https://gofile.io/*', 'https://www.gofile.io/*'],
  runAt: 'document_start',
  world: 'MAIN',
  main: startJd2Page,
});
