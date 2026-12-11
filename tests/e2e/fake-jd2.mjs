// E2E テスト用の作り物の JD2。127.0.0.1 の空いているポートで立てる。
// - ローカル API（Deprecated Api）：本物と同じく、Origin ヘッダーの付いたリクエストは断る（拡張機能が Origin を外せているかも確かめる）。
//   downloads・grabbed を書き換えると、ダウンロード一覧・リンクグラバーの中身が変わる
// - Click'n'Load：/jdcheck.js と /flashgot。flashgot に届いた本文（URLSearchParams）を残す
// calls は呼ばれたパス
import http from 'node:http';

export async function startFakeJd2() {
  const jd = {
    downloads: [],
    grabbed: [],
    calls: [],
    flashgot: [],
    rejected: 0,
    url: '',
    close: () => new Promise((r) => server.close(r)),
  };
  const server = http.createServer((req, res) => {
    const path = new URL(req.url, 'http://127.0.0.1').pathname;
    jd.calls.push(path);
    const send = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (path === '/jdcheck.js') {
      res.writeHead(200, { 'content-type': 'text/javascript' });
      return res.end("jdownloader=true;\nvar version='48637';\n");
    }
    if (path === '/flashgot') {
      let body = '';
      req.on('data', (c) => {
        body += c;
      });
      req.on('end', () => {
        jd.flashgot.push(new URLSearchParams(body));
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('success\n');
      });
      return;
    }
    if (req.headers.origin) {
      jd.rejected++;
      return send(403, { type: 'AUTH_FAILED' });
    }
    if (path === '/jd/version') return send(200, { data: 48637 });
    if (path === '/downloadsV2/queryLinks') return send(200, { data: jd.downloads });
    if (path === '/linkgrabberv2/queryLinks') return send(200, { data: jd.grabbed });
    return send(404, { type: 'API_COMMAND_NOT_FOUND' });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  jd.url = `http://127.0.0.1:${server.address().port}`;
  return jd;
}
