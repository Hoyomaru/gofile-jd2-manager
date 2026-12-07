# CLAUDE.md — gofile-tab-cleaner

GoFile のタブを整理する Chrome / Edge 拡張（TypeScript・WXT・MV3）。
使い方・判定のしくみ・安全のための決まりは README.md、ファイルの置き場所とテストは README の「開発メモ」にある。触る前にそこを読む。

## 確かめるコマンド

変えたら push の前にこれを通す（CI と同じもの）。

```
npm run check      # 型チェック・単体テスト（Vitest）・E2E（Playwright）。約 18 秒
npm test           # 単体テストだけ
npm run e2e        # ビルドして E2E だけ（初回は npx playwright install chromium）
```

## 進め方

- main へ直接 push しない（ルールセットで止まる）。ブランチを切って PR を作る。
- 必須のチェック `check (24.x)`・`check (26.x)`・`e2e` が通ると auto-merge でマージされる（`gh pr merge --auto --squash`）。
- squash でマージされ、PR のタイトルと本文がそのままコミットになる。タイトルは「領域：何をするか（補足）」、本文は「## 内容」と「## 確かめたこと（手元）」。
- Dependabot の PR は、メジャー以外は CI が通れば自動でマージされる（`.github/workflows/dependabot-auto-merge.yml`）。
- 文章（README・コメント・PR）は日本語で、むずかしい言葉を避けて書く。
- リリースは `package.json` の version を上げてコミットし、`v<版>` のタグを push する（下書きの Release に ZIP が付く。公開は持ち主が中身を見てから）。

## 気をつけること

- background で chrome API を呼ぶ処理とリスナーの登録は、すべて `main()` の中に書く。`src/background/` のモジュールも、読み込んだだけでは chrome API を呼ばない（WXT がビルド中に entrypoint を読み込むため）。
- GoFile の画面の見分け方（URL・タイトル・見出し・文言・パスワード欄の目印）は `src/utils/gofile.ts` にだけ書く。直す前に `tests/gofile.test.ts` に今の GoFile の形の例を足す。
- 履歴（`log`）と済み（`done`）の読み書きは background の列（`withLog`）でだけ行い、書くのは `src/background/log.ts` と `done.ts` だけ。ポップアップと設定の画面は storage.local に直接書かず、メッセージで頼む（テストで見張っている）。
- background が使う chrome API を増やしたら、`tests/fake-chrome.ts` にも足す。
- 単体テストは作り物の時計（`vi.useFakeTimers`）で進める。fake-chrome の storage は `setImmediate` で非同期なので、それも作り物にしないと時計を進めても処理が追いつかない。
- テストの `waitFor` には、確かめたい最後の状態を書く（途中の目印で止めない）。時計を進めている間の `setImmediate` は 1 ミリ秒ずつ後ろに回るので、時計の区切りが処理の途中に来るとそこで止まり、負荷が高い時だけまれに落ちる（#23 で直した例）。
- ポップアップの高さは 600px まで（E2E が見張っている）。
- 権限は最小限にする（`tabs` 権限は使わない）。権限を変えたら README の「必要な権限」の表も直す。
- gofile-jd2 からの知らせ（`window.postMessage({ source: 'gofile-jd2', type: 'sent', urls })`）の形を変えるときは、gofile-jd2 側と両方の README も一緒に直す。
