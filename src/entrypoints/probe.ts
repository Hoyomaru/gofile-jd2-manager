// 手動整理の時に background がタブへ入れて、ページの判定（utils/gofile.ts の probe）の結果を受け取る。
// 拡張機能を入れる前から開いていたタブには content script がないので、毎回これを入れて判定する。
// ビルドすると probe.js になり、main の戻り値が executeScript の結果になる。
import { defineUnlistedScript } from 'wxt/utils/define-unlisted-script';
import { probe } from '@/utils/gofile';

export default defineUnlistedScript(() => probe());
