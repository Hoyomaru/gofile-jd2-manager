import { test, vi } from 'vitest';
import assert from 'node:assert/strict';
import { serialQueue } from '@/background/core';

test('serialQueue: 前の処理が終わってから次を始める', async () => {
  const run = serialQueue();
  const order: string[] = [];
  let release!: () => void;
  const first = run(async () => {
    order.push('1 始め');
    await new Promise<void>((r) => {
      release = r;
    });
    order.push('1 終わり');
    return 1;
  });
  const second = run(() => {
    order.push('2');
    return 2;
  });
  await Promise.resolve();
  release();
  assert.deepEqual(await Promise.all([first, second]), [1, 2]);
  assert.deepEqual(order, ['1 始め', '1 終わり', '2']);
});

test('serialQueue: 前が失敗しても次は動き、失敗は呼んだ側に返る', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const run = serialQueue();
    const failed = run(() => Promise.reject(new Error('だめ')));
    const next = run(() => 'ok');
    await assert.rejects(failed, /だめ/);
    assert.equal(await next, 'ok');
    assert.equal(warn.mock.calls.length, 1);
  } finally {
    warn.mockRestore();
  }
});
