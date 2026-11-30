import test from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'stream';
import {waitForFirstChunk} from '../src/utils/http-client.js';

/**
 * waitForFirstChunk 是「首内容前可重放」的核心构件。
 *
 * 它判断的是「上游到底有没有开始吐正文」：
 *   - 有数据 → resolve，调用方可以安全 writeHead 并继续
 *   - 没数据就结束/报错 → reject，调用方还能换号重试
 *
 * 这条边界一旦判错，要么丢内容，要么把可救的失败变成不可救。
 */

test('有数据时立即返回首块', async () => {
    const stream = new PassThrough();
    const p = waitForFirstChunk(stream, {timeout: 1000});
    stream.write('data: hello\n\n');
    const {firstChunk, rest} = await p;
    assert.equal(firstChunk.toString(), 'data: hello\n\n');
    assert.equal(rest, stream, 'rest 必须是原流，不能另造');
});

test('首块包含已缓冲的全部字节，不丢数据', async () => {
    const stream = new PassThrough();
    const p = waitForFirstChunk(stream, {timeout: 1000});
    // 连续写入：第一块触发 resolve 前可能已经积压多块
    stream.write('A');
    stream.write('B');
    const {firstChunk} = await p;
    assert.ok(firstChunk.toString().includes('A'), '必须包含 A');
});

test('上游没吐任何数据就结束 → 报错（不能给客户端空 200）', async () => {
    const stream = new PassThrough();
    const p = waitForFirstChunk(stream, {timeout: 1000});
    stream.end();
    await assert.rejects(p, (err) => err.code === 'ECONNRESET');
});

test('上游在首块前断开 → 报错', async () => {
    const stream = new PassThrough();
    const p = waitForFirstChunk(stream, {timeout: 1000});
    stream.destroy(new Error('socket hang up'));
    await assert.rejects(p, (err) => !!(err.code || err.message));
});

test('上游发出 aborted 事件 → 报错', async () => {
    const stream = new PassThrough();
    const p = waitForFirstChunk(stream, {timeout: 1000});
    stream.emit('aborted');
    await assert.rejects(p, (err) => err.code === 'ECONNRESET');
});

test('超时无数据 → ETIMEDOUT', async () => {
    const stream = new PassThrough();
    await assert.rejects(
        waitForFirstChunk(stream, {timeout: 50}),
        (err) => err.code === 'ETIMEDOUT'
    );
});

test('失败时是 UpstreamNetworkError，可被 isNetworkError 识别（确保能触发换号）', async () => {
    const {isNetworkError} = await import('../src/utils/http-client.js');
    const stream = new PassThrough();
    const p = waitForFirstChunk(stream, {timeout: 50});
    try {
        await p;
        assert.fail('应当超时');
    } catch (err) {
        assert.equal(isNetworkError(err), true, '必须被判定为网络错误，否则不会换号重试');
    }
});

test('resolve 后不再监听，不会重复触发', async () => {
    const stream = new PassThrough();
    const {firstChunk} = await (async () => {
        const p = waitForFirstChunk(stream, {timeout: 1000});
        stream.write('x');
        return p;
    })();
    assert.equal(firstChunk.toString(), 'x');
    // 之后继续写不应抛错或影响已被清除的监听
    stream.write('y');
    assert.doesNotThrow(() => stream.end());
});

test('timeout=0 时不设超时，但数据到达仍能返回', async () => {
    const stream = new PassThrough();
    const p = waitForFirstChunk(stream, {timeout: 0});
    stream.write('data');
    const {firstChunk} = await p;
    assert.equal(firstChunk.toString(), 'data');
});
