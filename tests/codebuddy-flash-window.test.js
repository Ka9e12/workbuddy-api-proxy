import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, readFileSync} from 'fs';
import {tmpdir} from 'os';
import {join} from 'path';

// 用临时工作目录隔离状态文件（.codebuddy 相对 cwd），再动态导入单例
test('flash 24h 窗口：首次使用开始计时，窗口内累计，满 24h 后归零', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wbp-flash-'));
    const prev = process.cwd();
    process.chdir(dir);
    try {
        const {credentialStore: store} = await import('../src/services/codebuddy/credential-store.js?flash-test=' + Date.now() + Math.random());
        const t0 = new Date(2026, 11, 15, 1, 0, 0).getTime();

        store._recordFlashWindow(t0, 1200);
        let win = store.getFlashWindow(t0);
        assert.equal(win.usedTokens, 1200);
        assert.equal(win.limit, 50000000);
        assert.equal(win.calls, 1);
        assert.equal(win.expired, false);

        store._recordFlashWindow(t0 + 1000, 600);
        win = store.getFlashWindow(t0 + 2000);
        assert.equal(win.usedTokens, 1800);
        assert.equal(win.calls, 2);

        // 未到 24h 仍是同一窗口
        win = store.getFlashWindow(t0 + 23 * 60 * 60 * 1000);
        assert.equal(win.usedTokens, 1800);
        assert.equal(win.expired, false);

        // 满 24h 后按空窗返回
        win = store.getFlashWindow(t0 + 24 * 60 * 60 * 1000);
        assert.equal(win.expired, true);
        assert.equal(win.usedTokens, 0);

        // 过期后再使用：开启新窗口，从 0 重新累计
        store._recordFlashWindow(t0 + 24 * 60 * 60 * 1000 + 5, 30);
        win = store.getFlashWindow(t0 + 24 * 60 * 60 * 1000 + 10);
        assert.equal(win.usedTokens, 30);
        assert.equal(win.calls, 1);
        assert.equal(win.expired, false);
    } finally {
        process.chdir(prev);
        rmSync(dir, {recursive: true, force: true});
    }
});

test('flash 24h 窗口：多实例落盘合并增量，不互相覆盖、不重复累计', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wbp-flash-merge-'));
    const prev = process.cwd();
    process.chdir(dir);
    try {
        const {credentialStore: a} = await import('../src/services/codebuddy/credential-store.js?flash-merge-a=' + Date.now() + Math.random());
        const {credentialStore: b} = await import('../src/services/codebuddy/credential-store.js?flash-merge-b=' + Date.now() + Math.random());
        const t0 = new Date(2026, 11, 15, 1, 0, 0).getTime();

        // 两个 worker 各自记同一窗口的增量，依次 flush（读盘合并）
        a._recordFlashWindow(t0, 1000);
        a._flushFlashWindow();
        b._recordFlashWindow(t0 + 1000, 500);
        b._flushFlashWindow();

        const disk = JSON.parse(readFileSync(a.flashWindowFile, 'utf8'));
        const diskWin = disk.windows?.default;
        assert.equal(diskWin.usedTokens, 1500, '同窗口增量应相加而不是互相覆盖');
        assert.equal(diskWin.calls, 2);
        assert.equal(diskWin.startAt, t0);

        // 落盘后再次累计并 flush，不会把已落盘的重复累计
        a._recordFlashWindow(t0 + 2000, 200);
        a._flushFlashWindow();
        const disk2 = JSON.parse(readFileSync(a.flashWindowFile, 'utf8'));
        assert.equal(disk2.windows?.default?.usedTokens, 1700);
        assert.equal(disk2.windows?.default?.calls, 3);
    } finally {
        process.chdir(prev);
        rmSync(dir, {recursive: true, force: true});
    }
});
