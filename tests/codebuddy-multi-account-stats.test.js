import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'fs';
import {tmpdir} from 'os';
import {join} from 'path';
import {readFileSync} from 'node:fs';

test('formatTokenCount: 万/亿 口径', async () => {
    const {formatTokenCount} = await import('../src/utils/helpers.js');
    assert.equal(formatTokenCount(9999), '9,999');
    assert.equal(formatTokenCount(10000), '1.00万');
    assert.equal(formatTokenCount(50000000), '5000.00万');
    assert.equal(formatTokenCount(100000000), '1.00亿');
    assert.equal(formatTokenCount(123456789), '1.23亿');
    assert.equal(formatTokenCount(0), '0');
    assert.equal(formatTokenCount(null), '0');
});

test('多账号分账：daily usage 按账号隔离，flash 窗口按账号独立', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wbp-multiacc-'));
    const prev = process.cwd();
    process.chdir(dir);
    try {
        const {credentialStore: store} = await import(
            '../src/services/codebuddy/credential-store.js?multiacc=' + Date.now() + Math.random()
        );
        const t0 = Date.now();
        // 同一时刻两个国际站账号各调用一次 flash
        store.recordDailyUsage(100, 10, 0, 5, 'intl', 'deepseek-v4.1-flash', 'accA.json');
        store.recordDailyUsage(200, 20, 0, 7, 'intl', 'deepseek-v4.1-flash', 'accB.json');

        const nowDate = new Date();
        const month = `${nowDate.getFullYear()}-${String(nowDate.getMonth() + 1).padStart(2, '0')}`;
        const dayKey = String(nowDate.getDate()).padStart(2, '0');
        const day = store.getDailyUsage(month)[dayKey];
        assert.ok(day.by_account, '应记录按账号明细');
        assert.equal(day.by_account['accA.json'].api_calls, 1);
        assert.equal(day.by_account['accB.json'].api_calls, 1);
        assert.equal(day.by_account['accA.json'].input_tokens, 100);
        assert.equal(day.by_account['accB.json'].input_tokens, 200);

        // flash 24h 窗口按账号独立累计，互不覆盖
        const wA = store.getFlashWindow(t0 + 1000, 'accA.json');
        const wB = store.getFlashWindow(t0 + 1000, 'accB.json');
        assert.equal(wA.usedTokens, 110);
        assert.equal(wB.usedTokens, 220);
        assert.ok(wA.startAt > 0);
        assert.ok(wB.startAt > 0);
    } finally {
        process.chdir(prev);
        rmSync(dir, {recursive: true, force: true});
    }
});

test('quota 窗口按账号分账：byAccount 视图 + 兼容视图取最新', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wbp-quota-acc-'));
    const prev = process.cwd();
    process.chdir(dir);
    try {
        const {credentialStore: store} = await import(
            '../src/services/codebuddy/credential-store.js?quotaacc=' + Date.now() + Math.random()
        );
        const t0 = 1700000000000;
        const resetAt = t0 + 3600000;
        store.noteQuotaWindow({realm: 'intl', model: 'deepseek-v4.1-flash', percent: 30, resetAt, now: t0, account: 'accA.json'});
        store.noteQuotaWindow({realm: 'intl', model: 'deepseek-v4.1-flash', percent: 80, resetAt, now: t0 + 1000, account: 'accB.json'});

        const win = store.getQuotaWindows(t0 + 2000);
        assert.equal(win.intl.byAccount['accA.json']['deepseek-v4.1-flash'].percent, 30);
        assert.equal(win.intl.byAccount['accB.json']['deepseek-v4.1-flash'].percent, 80);
        // 兼容视图取 updatedAt 最新的账号
        assert.equal(win.intl['deepseek-v4.1-flash'].percent, 80);

        // 落盘后再读回，分账号不丢
        const disk = JSON.parse(readFileSync(store.quotaWindowsFile, 'utf8'));
        assert.equal(disk.windows.intl['accA.json']['deepseek-v4.1-flash'].percent, 30);
        assert.equal(disk.windows.intl['accB.json']['deepseek-v4.1-flash'].percent, 80);
    } finally {
        process.chdir(prev);
        rmSync(dir, {recursive: true, force: true});
    }
});
