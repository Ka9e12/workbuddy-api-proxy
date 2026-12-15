import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'events';
import {SSEWriter, ClaudeStreamState} from '../src/services/codebuddy/translator.js';

/**
 * 造一个可用的假响应对象。
 *
 * 只实现 SSEWriter 真正用到的成员：write / writableEnded / destroyed / socket / on
 */
function fakeRes({writableEnded = false, destroyed = false, socketDestroyed = false} = {}) {
    const res = new EventEmitter();
    res.writableEnded = writableEnded;
    res.destroyed = destroyed;
    res.socket = {destroyed: socketDestroyed};
    res.written = [];
    res.write = (chunk) => {
        // 模拟真实 Node 行为：往已结束的流写会抛错
        if (res.writableEnded) {
            const err = new Error('write after end');
            err.code = 'ERR_STREAM_WRITE_AFTER_END';
            throw err;
        }
        res.written.push(chunk);
        return true;
    };
    return res;
}

test('正常连接时正常写入', () => {
    const res = fakeRes();
    const w = new SSEWriter(res);
    assert.equal(w.write('ping', {a: 1}), true);
    assert.equal(res.written.length, 1);
    assert.match(res.written[0], /event: ping/);
});

test('客户端触发 close 后停止写入', () => {
    const res = fakeRes();
    const w = new SSEWriter(res);
    res.emit('close');
    assert.equal(w.isWritable(), false);
    assert.equal(w.write('ping', {}), false);
    assert.equal(res.written.length, 0);
});

test('响应流已结束时不写入', () => {
    const res = fakeRes({writableEnded: true});
    const w = new SSEWriter(res);
    assert.equal(w.write('ping', {}), false);
});

test('响应已销毁时不写入', () => {
    const res = fakeRes({destroyed: true});
    const w = new SSEWriter(res);
    assert.equal(w.write('ping', {}), false);
});

test('底层 socket 已销毁时不写入', () => {
    // socket 断掉但 res 状态还没更新的窗口期，也要拦住
    const res = fakeRes({socketDestroyed: true});
    const w = new SSEWriter(res);
    assert.equal(w.write('ping', {}), false);
});

test('写入抛错时标记关闭，后续不再尝试', () => {
    const res = fakeRes();
    const w = new SSEWriter(res);
    // 模拟竞态：检查时还可用，写的时候已经结束
    res.write = () => {
        throw new Error('boom');
    };
    assert.equal(w.write('ping', {}), false);
    assert.equal(w.isWritable(), false);
    // 第二次直接短路，不会再次调用 res.write
    assert.equal(w.write('ping', {}), false);
});

test('响应流 error 事件后停止写入', () => {
    const res = fakeRes();
    const w = new SSEWriter(res);
    res.emit('error', new Error('socket hang up'));
    assert.equal(w.write('ping', {}), false);
});

test('没有 res 时不抛错', () => {
    const w = new SSEWriter(null);
    assert.equal(w.isWritable(), false);
    assert.equal(w.write('ping', {}), false);
});

test('上游流中断时发 SSE error 事件而不是 stop_reason=error', () => {
    const res = fakeRes();
    const w = new SSEWriter(res);
    const state = new ClaudeStreamState(w);

    state.startMessage('test-model');
    state.emitError('模型请求异常，请稍后重试。\nstream aborted');

    const text = res.written.join('');
    assert.match(text, /event: error/);
    const errorLine = res.written.find((line) => line.startsWith('event: error'));
    const dataLine = errorLine.split('\n')[1];
    const payload = JSON.parse(dataLine.replace(/^data: /, ''));
    assert.equal(payload.type, 'error');
    assert.equal(payload.error.type, 'api_error');
    assert.match(payload.error.message, /模型请求异常/);

    // 错误事件之后不应再写出合法协议里不存在的 stop_reason=error
    assert.doesNotMatch(text, /"stop_reason":"error"/);

    // 重复错误事件只发一次
    const before = res.written.length;
    state.emitError('again');
    assert.equal(res.written.length, before);
});

test('消息已结束后不再发 error 事件', () => {
    const res = fakeRes();
    const w = new SSEWriter(res);
    const state = new ClaudeStreamState(w);

    state.startMessage('test-model');
    state.endMessage('end_turn');
    const before = res.written.length;

    state.emitError('late error');
    assert.equal(res.written.length, before);
    assert.doesNotMatch(res.written.join(''), /event: error/);
});
