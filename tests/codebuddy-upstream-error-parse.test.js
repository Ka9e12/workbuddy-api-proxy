import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'fs';
import {join} from 'path';
import {fileURLToPath} from 'url';

const root = fileURLToPath(new URL('..', import.meta.url));

/**
 * 上游错误体有多种包装深度，业务码藏在不同位置。
 * 解析漏掉任一种，都会让「额度耗尽」被误判成普通限流。
 */
function parseCode(errorBody) {
    const parsed = JSON.parse(errorBody);
    return parsed?.code ?? parsed?.data?.code ?? parsed?.error?.code ?? parsed?.error?.data?.code ?? null;
}

test('国内站扁平结构 {"code":N}', () => {
    assert.equal(parseCode('{"code":11128,"msg":"unapproved channel"}'), 11128);
    assert.equal(parseCode('{"code":6021,"msg":"queue full"}'), 6021);
});

test('国际站三层结构 {"error":{"data":{"code":N}}}', () => {
    // 这是实际导致 bug 的形态：只查前两层会返回 null，
    // 于是 14018（额度耗尽）被当成普通 429 软冷却，每十分钟重撞一次空号。
    const body = '{"error":{"data":{"code":14018,"msg":"Credits exhausted. Please visit the link below"}}}';
    assert.equal(parseCode(body), 14018);
});

test('中间层结构 {"error":{"code":N}}', () => {
    assert.equal(parseCode('{"error":{"code":429,"message":"rate limited"}}'), 429);
});

test('无 code 时返回 null 而不是抛错', () => {
    assert.equal(parseCode('{"msg":"something"}'), null);
    assert.equal(parseCode('{"error":{"message":"no code"}}'), null);
});

test('源码里确实覆盖了四层解析路径', () => {
    // 防回归：这条断言盯的是实现本身，避免以后有人「简化」掉深路径
    const src = readFileSync(join(root, 'src/services/codebuddy/api.js'), 'utf8');
    const fn = src.slice(src.indexOf('function parseUpstreamError'), src.indexOf('function parseUpstreamError') + 800);
    assert.match(fn, /error\?\.data\?\.code/, '必须解析 error.data.code（国际站形态）');
    assert.match(fn, /error\?\.code/, '必须解析 error.code');
    assert.match(fn, /data\?\.code/, '必须解析 data.code');
});

test('额度耗尽码 14018 在账号冷却逻辑里按余额不足处理', () => {
    // 14018 是「账号没额度」，语义等同 402，必须硬冷却而不是软冷却
    const src = readFileSync(join(root, 'src/services/codebuddy/auth.js'), 'utf8');
    const fn = src.slice(src.indexOf('export function noteUpstreamFailure'), src.indexOf('export function noteStreamOutcome'));
    assert.match(fn, /14018/, '必须识别 14018');
    assert.match(fn, /untilNext4AM/, '额度耗尽应冷却到次日，而不是 10 分钟');
});
