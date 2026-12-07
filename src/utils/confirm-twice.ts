// 2回押して確定するボタン（ポップアップと設定画面で共通の決まりごと）。
// 1回目でボタンの文字が data-confirm に変わり、4秒以内にもう一度押すと実行する。フォーカスが外れたら元に戻す
export function confirmTwice(btn: HTMLButtonElement, action: () => void): void {
  const label = btn.textContent;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const reset = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    btn.textContent = label;
    btn.classList.remove('armed');
  };
  btn.addEventListener('click', () => {
    if (timer) {
      reset();
      action();
      return;
    }
    btn.textContent = btn.dataset.confirm ?? label;
    btn.classList.add('armed');
    timer = setTimeout(reset, 4000);
  });
  btn.addEventListener('blur', () => {
    if (timer) reset();
  });
}
