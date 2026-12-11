// JD2 のローカル API は、Origin ヘッダーの付いたリクエストを断る（ほかの Web ページから勝手に操作されないための仕組み）。
// 拡張機能の fetch には Origin が付くので、この拡張機能自身が JD2 に送る時だけ外す。
// 対象は 127.0.0.1 / localhost と、Click'n'Load の接続先にしたほかの PC（呼ぶ時に足す）。
// （linkex-jd2 の src/background/origin-rule.ts と同じ決まり）
import { browser } from 'wxt/browser';

const RULE_ID = 1;
const LOCAL_HOSTS = ['127.0.0.1', 'localhost'];

// session rule はブラウザを閉じるまで残る。service worker が起きてから最初に JD2 を呼ぶ前に入れ直す
// （同じ ID を消してから足すので重ならない）。ほかの PC を呼ぶ時は、その名前を足して入れ直す
const hosts = new Set(LOCAL_HOSTS);
let installed: Promise<void> | null = null;
export function installOriginRule(host?: string): Promise<void> {
  if (host && !hosts.has(host)) {
    hosts.add(host);
    installed = null;
  }
  const dnr = browser.declarativeNetRequest;
  installed ??= dnr
    .updateSessionRules({
      removeRuleIds: [RULE_ID],
      addRules: [
        {
          id: RULE_ID,
          priority: 1,
          action: {
            type: dnr.RuleActionType.MODIFY_HEADERS,
            requestHeaders: [{ header: 'origin', operation: dnr.HeaderOperation.REMOVE }],
          },
          condition: {
            requestDomains: [...hosts],
            initiatorDomains: [browser.runtime.id],
            resourceTypes: [dnr.ResourceType.XMLHTTPREQUEST, dnr.ResourceType.OTHER],
          },
        },
      ],
    })
    .catch((e: unknown) => {
      installed = null; // 次に呼ぶ時に入れ直す
      throw e;
    });
  return installed;
}
