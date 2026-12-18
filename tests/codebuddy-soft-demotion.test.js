import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm, mkdir, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {TenantTokenManager} from '../src/services/codebuddy/tenant-token-manager.js';

async function withManager(names, run, options = {}) {
    const dir = await mkdtemp(join(tmpdir(), 'codebuddy-demote-'));
    try {
        await mkdir(join(dir, 'credentials'), {recursive: true});
        const now = Math.floor(Date.now() / 1000);
        for (const [i, name] of names.entries()) {
            await writeFile(
                join(dir, 'credentials', name),
                JSON.stringify({
                    bearer_token: `t${i}`,
                    user_id: `u${i}`,
                    created_at: now,
                    expires_in: 999999
                })
            );
        }
        await run(new TenantTokenManager(dir, options), dir);
    } finally {
        await rm(dir, {recursive: true, force: true});
    }
}

test('窗口内连续限流两次后触发软降级，排到有效队列末尾', async () => {
    await withManager(['a.json', 'b.json', 'c.json'], (tm) => {
        tm.setPriorityOrder(['a.json', 'b.json', 'c.json']);
        // 先清掉限流冷却，只留软降级状态：模拟冷却已过期但降级窗口仍在
        assert.equal(tm.noteSoftDemotion(0), false);
        assert.equal(tm.noteSoftDemotion(0), true);
        assert.equal(tm.isSoftDemoted(0), true);
        // 降级号可用（无冷却），但被排到队尾
        assert.equal(tm.getNextCredential({}).user_id, 'u1');
    });
});

test('全部号都降级时仍按原优先级取第一个，不会返回 null', async () => {
    await withManager(['a.json', 'b.json', 'c.json'], (tm) => {
        tm.setPriorityOrder(['a.json', 'b.json', 'c.json']);
        for (let i = 0; i < 3; i++) {
            tm.noteSoftDemotion(i);
            tm.noteSoftDemotion(i);
        }
        assert.equal(tm.getNextCredential({}).user_id, 'u0');
    });
});

test('noteSuccess 立即解除软降级，但不自动切回更靠前的账号', async () => {
    await withManager(['a.json', 'b.json', 'c.json'], (tm) => {
        tm.setPriorityOrder(['a.json', 'b.json', 'c.json']);
        tm.noteSoftDemotion(0);
        tm.noteSoftDemotion(0);
        assert.equal(tm.isSoftDemoted(0), true);
        assert.equal(tm.getNextCredential({}).user_id, 'u1');

        tm.noteSuccess(0);
        assert.equal(tm.isSoftDemoted(0), false);
        // 当前活跃号已固定在 u1，更靠前的账号恢复后不自动切回
        assert.equal(tm.getNextCredential({}).user_id, 'u1');
    });
});

test('降级窗口过期后自动回位，且不改变用户优先级顺序本身', async () => {
    await withManager(['a.json', 'b.json', 'c.json'], async (tm) => {
        tm.setPriorityOrder(['a.json', 'b.json', 'c.json']);
        tm.noteSoftDemotion(0);
        tm.noteSoftDemotion(0);
        assert.equal(tm.isSoftDemoted(0), true);
        assert.deepEqual(tm.priorityOrder, ['a.json', 'b.json', 'c.json']);

        // 把 until 改成过去时间，模拟窗口过期
        const rec = tm.softDemoted.get(0);
        rec.until = Date.now() - 1;
        assert.equal(tm.isSoftDemoted(0), false);
        assert.equal(tm.getNextCredential({}).user_id, 'u0');
    });
});

test('兜底探测（fromFallback）不推进软降级计数', async () => {
    await withManager(['a.json', 'b.json'], (tm) => {
        tm.setPriorityOrder(['a.json', 'b.json']);
        for (let i = 0; i < 5; i++) {
            tm.noteSoftRateLimit(0, {fromFallback: true});
            tm.resetRateLimit(0);
        }
        assert.equal(tm.isSoftDemoted(0), false);
        assert.equal(tm.getNextCredential({}).user_id, 'u0');
    });
});

test('真实限流路径会触发软降级并暴露在面板信息里', async () => {
    await withManager(['a.json', 'b.json'], (tm) => {
        tm.setPriorityOrder(['a.json', 'b.json']);
        tm.noteSoftRateLimit(0);
        // 第一次只冷却，不降级；让冷却自然过期（不是手动 reset），再次撞墙才降级
        tm.rateLimitedIndexes.get(0).expiry = Date.now() - 1;
        tm.isRateLimited(0); // 触发惰性清理
        tm.noteSoftRateLimit(0);
        assert.equal(tm.isSoftDemoted(0), true);
        // 冷却仍在，先清冷却再看排序
        tm.rateLimitedIndexes.delete(0);
        const info = tm.getCredentialsInfo();
        const a = info.find((c) => c.userId === 'u0');
        assert.equal(a.isSoftDemoted, true);
        assert.ok(a.softDemotionRemainingMs > 0);
        assert.equal(a.softDemotionStrikes, 2);
        assert.equal(tm.getNextCredential({}).user_id, 'u1');
    });
});

test('删除凭证时软降级索引同步平移', async () => {
    await withManager(['a.json', 'b.json', 'c.json'], async (tm, dir) => {
        tm.setPriorityOrder(['a.json', 'b.json', 'c.json']);
        tm.noteSoftDemotion(1);
        tm.noteSoftDemotion(1);
        assert.equal(tm.isSoftDemoted(1), true);
        await tm.deleteCredential(0);
        // 原 index 1（b）现在变成 index 0，降级状态跟着平移
        assert.equal(tm.isSoftDemoted(0), true);
        assert.equal(tm.isSoftDemoted(1), false);
    });
});
