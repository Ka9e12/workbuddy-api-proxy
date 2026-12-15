import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'fs';
import {tmpdir} from 'os';
import {join} from 'path';
import {parseUsageQuota, parseQuotaResetAt} from '../src/services/codebuddy/quota-window.js';

test('parseQuotaResetAt: 秒级时间戳转毫秒，兼容字符串', () => {
    assert.equal(parseQuotaResetAt(1797350400), 1797350400000);
    assert.equal(parseQuotaResetAt('1797350400'), 1797350400000);
    assert.equal(parseQuotaResetAt(''), 0);
    assert.equal(parseQuotaResetAt(null), 0);
    assert.equal(parseQuotaResetAt('abc'), 0);
    // 毫秒级输入不被重复放大
    assert.equal(parseQuotaResetAt(1797350400000), 1797350400000);
});

test('parseUsageQuota: 解析上游 usage.quota，无效时返回 null', () => {
    const q = parseUsageQuota({
        quota: {model: 'deepseek-v4.1-flash', percent: 76, reset_at: 1797350400, shared_models: ['a', 'b']}
    });
    assert.deepEqual(q, {
        model: 'deepseek-v4.1-flash',
        percent: 76,
        resetAt: 1797350400000,
        sharedModels: ['a', 'b']
    });

    assert.equal(parseUsageQuota({}), null);
    assert.equal(parseUsageQuota({quota: null}), null);
    assert.equal(parseUsageQuota({quota: {model: 'x', percent: -1, reset_at: 1797350400}}), null);
    assert.equal(parseUsageQuota({quota: {model: 'x', percent: 50, reset_at: 0}}), null);
});

test('credentialStore.noteQuotaWindow: 同键后者更新胜出并持久化，过期窗口剔除', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wbp-quota-'));
    const prev = process.cwd();
    process.chdir(dir);
    try {
        const mod = await import(
            '../src/services/codebuddy/credential-store.js?quota-test=' + Date.now() + Math.random()
        );
        const store = mod.credentialStore;
        const t0 = 1700000000000;
        const resetAt = t0 + 3600000;

        // 记录一个窗口
        assert.equal(
            store.noteQuotaWindow({realm: 'intl', model: 'deepseek-v4.1-flash', percent: 50, resetAt, now: t0}),
            true
        );
        const win = store.getQuotaWindows(t0);
        assert.equal(win.intl['deepseek-v4.1-flash'].percent, 50);
        assert.equal(win.intl['deepseek-v4.1-flash'].resetAt, resetAt);

        // 同键更新的上报胜出
        assert.equal(
            store.noteQuotaWindow({realm: 'intl', model: 'deepseek-v4.1-flash', percent: 60, resetAt, now: t0 + 1000}),
            true
        );
        assert.equal(store.getQuotaWindows(t0 + 1000).intl['deepseek-v4.1-flash'].percent, 60);

        // 旧上报不覆盖新上报
        store.noteQuotaWindow({realm: 'intl', model: 'deepseek-v4.1-flash', percent: 40, resetAt, now: t0 - 1000});
        assert.equal(store.getQuotaWindows(t0 + 1000).intl['deepseek-v4.1-flash'].percent, 60);

        // 已过期的 resetAt 拒绝记录
        assert.equal(
            store.noteQuotaWindow({realm: 'intl', model: 'deepseek-v4.1-flash', percent: 99, resetAt: t0, now: t0 + 5000}),
            false
        );

        // 时间推进到 resetAt 之后，窗口被剔除
        assert.deepEqual(store.getQuotaWindows(resetAt + 1), {});
    } finally {
        process.chdir(prev);
        rmSync(dir, {recursive: true, force: true});
    }
});
