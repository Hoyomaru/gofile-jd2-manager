// Gofile のページで動く。
// - gofile-jd2 が JD2 へ送ったという知らせを受け取り、background に「ダウンロード済み」として記録してもらう（全ページ）
// - /d/<id> ページで「不存在」表示を検出し、background に知らせる
// - 「Too many requests」ページなら、background が決めた時間だけ待って再読み込みする
// - パスワードの入力待ちを background に知らせる
// 判定の決まりは utils/gofile.ts にある。
import { browser } from 'wxt/browser';
import { defineContentScript } from 'wxt/utils/define-content-script';
import { contentIdFromUrl, isLoadingTitle, probe } from '@/utils/gofile';
import type { TooManyReply } from '@/utils/tab-cleaner';

export default defineContentScript({
  matches: ['https://gofile.io/*', 'https://www.gofile.io/*'],
  runAt: 'document_idle',
  main,
});

function main(): void {
  const currentId = () => contentIdFromUrl(location.href);

  // ---- gofile-jd2 からの「送った」知らせ ----
  // 形: window.postMessage({ source: 'gofile-jd2', type: 'sent', urls: [...] }, location.origin)
  // 同じページから出たものだけを受け取る（ほかのフレームやサイトからのものは無視）
  window.addEventListener('message', (e: MessageEvent) => {
    const d = e.data as { source?: unknown; type?: unknown; urls?: unknown } | null;
    if (e.source !== window || e.origin !== location.origin) return;
    if (d?.source !== 'gofile-jd2' || d.type !== 'sent' || !Array.isArray(d.urls)) return;
    const urls = d.urls.filter((u): u is string => typeof u === 'string');
    if (urls.length) browser.runtime.sendMessage({ type: 'sent', urls }).catch(() => {});
  });

  // ---- Too many requests：時間をおいて再読み込み ----
  const id = currentId();
  if (id && probe() === 'tooMany') {
    (browser.runtime.sendMessage({ type: 'tooMany', contentId: id }) as Promise<TooManyReply | undefined>)
      .then((r) => {
        if (!r || 'off' in r) return;
        if (r.delay == null) {
          document.title = `✕ 再試行を中止 (${r.max}回) · ${id}`;
          return;
        }
        // タイトルを変えるたびに background が起こされるので、残り秒数を毎秒書き換えずに
        // 再試行の時刻を 1 回だけ出す
        const due = new Date(Date.now() + r.delay).toLocaleTimeString('ja-JP', {
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
        });
        document.title = `⏳ ${due} に再試行 (${r.attempt}/${r.max}) · ${id}`;
        setTimeout(() => location.reload(), r.delay);
      })
      .catch(() => {});
    return;
  }

  // 普通に開けたので、このタブの再試行回数を数え直してもらう
  if (id) browser.runtime.sendMessage({ type: 'loaded' }).catch(() => {});

  // ---- 不存在・パスワード待ちの検出 ----
  // Gofile は SPA なので、表示が書き換わるたびに少し待ってから判定する。
  // 監視はページを開いてから WATCH_LIMIT の間だけにし（判定のあとも監視し続けると、開いているタブの数だけ
  // 無駄に動く）、SPA の中で別のページへ移った時に監視をやり直す。
  // パスワード待ちの間は、入力されて中身が出るまで監視を続ける（時間の上限なし）。
  const WATCH_LIMIT = 60_000;
  let reportedFor: string | null = null; // 不存在を報告済みの contentId（同じ id で二重送信しない）
  let passwordFor: string | null = null; // パスワード待ちを報告中の contentId
  let timer: ReturnType<typeof setTimeout> | undefined;
  let limit: ReturnType<typeof setTimeout> | undefined;

  const observer = new MutationObserver(() => {
    clearTimeout(timer);
    timer = setTimeout(check, 300);
  });

  function check(): void {
    const id = currentId();
    const found = id ? probe() : null;
    if (passwordFor && (passwordFor !== id || (found !== 'password' && !isLoadingTitle(document.title)))) {
      // パスワードを入れて中身が出た、または別のページへ移った
      passwordFor = null;
      browser.runtime.sendMessage({ type: 'passwordDone' }).catch(() => {});
      // 待っている間は止めていた監視の時間切れを、ここから掛け直す
      clearTimeout(limit);
      limit = setTimeout(stop, WATCH_LIMIT);
    }
    if (!id) return;
    if (found === 'password' && passwordFor !== id) {
      passwordFor = id;
      clearTimeout(limit); // 入力されるまで見続ける
      browser.runtime.sendMessage({ type: 'password', contentId: id }).catch(() => {});
      return;
    }
    if (found === 'notFound' && reportedFor !== id) {
      reportedFor = id;
      browser.runtime.sendMessage({ type: 'notFound', contentId: id }).catch(() => {});
      stop();
    }
  }

  function stop(): void {
    observer.disconnect();
    clearTimeout(timer);
    clearTimeout(limit);
  }

  function watch(): void {
    stop();
    observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
    limit = setTimeout(() => {
      if (!passwordFor) stop();
    }, WATCH_LIMIT);
    check();
  }

  // pushState・戻る・進むなど、同じページの中で URL が変わった時（Navigation API、Chrome 102 以降）
  (window as { navigation?: EventTarget }).navigation?.addEventListener('currententrychange', watch);
  watch();
}
