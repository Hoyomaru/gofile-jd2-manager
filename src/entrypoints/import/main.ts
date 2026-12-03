// 済みの記録を読み込む画面。選んだファイルの中身を確かめて件数を見せ、「読み込む」で background に合わせてもらう
// （済みの記録の書き込みは background の 1 本の列で行う決まりなので、ここから storage には書かない）
import { browser } from 'wxt/browser';
import { parseDoneExport, type DoneRecord } from '@/utils/tab-cleaner';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const file = $<HTMLInputElement>('file');
const go = $<HTMLButtonElement>('go');
const preview = $('preview');
const result = $('result');

type ImportReply = { added: number; updated: number; total: number; invalid?: number } | { error: string };

let pending: DoneRecord | null = null;

function say(el: HTMLElement, text: string, tone: '' | 'warn' | 'ok' = ''): void {
  el.textContent = text;
  el.className = `result ${tone}`.trim();
}

file.addEventListener('change', async () => {
  pending = null;
  go.disabled = true;
  say(result, '');
  const f = file.files?.[0];
  if (!f) { say(preview, ''); return; }
  let data: unknown;
  try {
    data = JSON.parse(await f.text());
  } catch {
    say(preview, 'JSON として読めませんでした。ポップアップの「書き出す」で作ったファイルを選んでください。', 'warn');
    return;
  }
  const parsed = parseDoneExport(data);
  if (!parsed) {
    say(preview, '済みの記録のファイルではありません。ポップアップの「書き出す」で作ったファイルを選んでください。', 'warn');
    return;
  }
  const n = Object.keys(parsed.done).length;
  let text = `${n} 件の記録があります`;
  if (parsed.invalid) text += `。形の違う ${parsed.invalid} 件は読み込みません`;
  say(preview, text, n ? '' : 'warn');
  if (!n) return;
  pending = parsed.done;
  go.disabled = false;
});

go.addEventListener('click', async () => {
  if (!pending) return;
  go.disabled = true;
  const r = (await browser.runtime.sendMessage({ type: 'importDone', done: pending }).catch(() => null)) as ImportReply | null;
  if (!r) { say(result, '読み込めませんでした（応答がありません）。拡張機能を再読み込みしてから、もう一度試してください。', 'warn'); go.disabled = false; return; }
  if ('error' in r) { say(result, `読み込めませんでした（${r.error}）。`, 'warn'); go.disabled = false; return; }
  pending = null;
  say(result, `${r.added} 件を足し、${r.updated} 件の時刻を新しくしました。記録は全部で ${r.total} 件です。`, 'ok');
});
