// ---- パスワード待ち（content script からの報告）----
// storage.session の password に { tabId: contentId } で覚える。入力して中身が出た・別の ID へ移った・
// 新しいページが始まった（content script の loaded・tooMany）・タブを閉じたら消す。
import { browser } from 'wxt/browser';
import type { TabId } from './core';

type PasswordMap = Record<string, string>;

export const getPasswordMap = async (): Promise<PasswordMap> =>
  ((await browser.storage.session.get('password')) as { password?: PasswordMap }).password ?? {};

export async function setPassword(tabId: TabId, contentId: string | null): Promise<void> {
  const password = await getPasswordMap();
  if (contentId) password[tabId] = contentId;
  else if (Object.hasOwn(password, tabId)) delete password[tabId];
  else return;
  await browser.storage.session.set({ password });
}
