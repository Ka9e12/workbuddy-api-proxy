import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {
    ACCOUNT_BACKOFF_BASE_MS,
    ACCOUNT_BACKOFF_MAX_MS,
    ACCOUNT_POLICY_STALE_MS,
    DEFAULT_JITTER_MAX_MS,
    TASK_PAUSE_BASE_MS,
    TASK_PAUSE_MAX_MS,
    checkAccountGate,
    checkTaskGate,
    clearTaskPause,
    computeBackoffMs,
    isRateLimitError,
    jitterDelayMs,
    localTimeKeys,
    pruneExpired,
    recordAccountOutcome,
    recordTaskRateLimit,
    stableHash
} from '../src/services/codebuddy/schedule-policy.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const projectRoot = join(__dirname, '..');

test('stableHash 确定性且稳定', () => {
    assert.equal(stableHash('abc'), stableHash('abc'));
    assert.notEqual(stableHash('abc'), stableHash('abd'));
    assert.ok(stableHash('abc') >= 0 && stableHash('abc') <= 0xffffffff);
});

test('jitterDelayMs：同任务同日同时段固定，上限内', () => {
    const a = jitterDelayMs({task: 'checkin', scope: 'u1', dateKey: '2026-12-15', hourKey: '08'});
    const b = jitterDelayMs({task: 'checkin', scope: 'u1', dateKey: '2026-12-15', hourKey: '08'});
    assert.equal(a, b);
    assert.ok(a >= 0 && a < DEFAULT_JITTER_MAX_MS);
});

test('jitterDelayMs：不同账号偏移不同；maxMs=0 时归零', () => {
    const a = jitterDelayMs({task: 'growth', scope: 'u1', dateKey: '2026-12-15', hourKey: '09', maxMs: 5000});
    const b = jitterDelayMs({task: 'growth', scope: 'u2', dateKey: '2026-12-15', hourKey: '09', maxMs: 5000});
    assert.notEqual(a, b);
    assert.equal(jitterDelayMs({task: 'growth', scope: 'u1', maxMs: 0}), 0);
    assert.equal(jitterDelayMs({task: 'growth', scope: 'u1', maxMs: -1}), 0);
});

test('computeBackoffMs：指数增长、封顶', () => {
    assert.equal(computeBackoffMs(1, 1000, 10000), 1000);
    assert.equal(computeBackoffMs(2, 1000, 10000), 2000);
    assert.equal(computeBackoffMs(3, 1000, 10000), 4000);
    assert.equal(computeBackoffMs(10, 1000, 10000), 10000);
});

test('recordAccountOutcome：失败退避、成功清零；429 不积累账号退避', () => {
    const policy = {};
    const now = 1_000_000;
    recordAccountOutcome(policy, 'growth', 'u1', {ok: false, status: 500, error: 'boom', now});
    assert.equal(policy.accounts.growth.u1.fails, 1);
    assert.equal(policy.accounts.growth.u1.nextAt, now + ACCOUNT_BACKOFF_BASE_MS);
    assert.equal(checkAccountGate(policy, 'growth', 'u1', now).allowed, false);

    recordAccountOutcome(policy, 'growth', 'u1', {ok: false, status: 500, error: 'boom2', now: now + 1});
    assert.equal(policy.accounts.growth.u1.fails, 2);
    assert.equal(policy.accounts.growth.u1.nextAt, now + 1 + ACCOUNT_BACKOFF_BASE_MS * 2);

    // 退避到期后可放行
    assert.equal(checkAccountGate(policy, 'growth', 'u1', now + 10 * ACCOUNT_BACKOFF_MAX_MS).allowed, true);

    // 成功清零
    recordAccountOutcome(policy, 'growth', 'u1', {ok: true, now});
    assert.equal(policy.accounts.growth.u1, undefined);

    // 429 只交给任务级降频，不写账号退避
    recordAccountOutcome(policy, 'growth', 'u2', {ok: false, status: 429, error: 'rate', now});
    assert.equal(policy.accounts.growth.u2, undefined);
});

test('isRateLimitError：识别 status/code 429', () => {
    assert.equal(isRateLimitError({status: 429}), true);
    assert.equal(isRateLimitError({code: 429}), true);
    assert.equal(isRateLimitError({status: 500}), false);
    assert.equal(isRateLimitError(null), false);
});

test('recordTaskRateLimit / checkTaskGate / clearTaskPause：429 降频暂停翻倍且可清除', () => {
    const policy = {};
    const now = 2_000_000;
    recordTaskRateLimit(policy, 'checkin', now);
    assert.equal(policy.tasks.checkin.pauseCount, 1);
    assert.equal(policy.tasks.checkin.pausedUntil, now + TASK_PAUSE_BASE_MS);
    assert.equal(checkTaskGate(policy, 'checkin', now).allowed, false);
    assert.equal(checkTaskGate(policy, 'checkin', now + TASK_PAUSE_BASE_MS).allowed, true);

    recordTaskRateLimit(policy, 'checkin', now);
    assert.equal(policy.tasks.checkin.pauseCount, 2);
    assert.equal(policy.tasks.checkin.pausedUntil, now + TASK_PAUSE_BASE_MS * 2);

    // 封顶
    for (let i = 0; i < 20; i++) recordTaskRateLimit(policy, 'checkin', now);
    assert.equal(policy.tasks.checkin.pausedUntil, now + TASK_PAUSE_MAX_MS);

    clearTaskPause(policy, 'checkin');
    assert.equal(policy.tasks.checkin, undefined);
    assert.equal(checkTaskGate(policy, 'checkin', now).allowed, true);
});

test('pruneExpired：清理陈旧账号记录，保留未过期/仍在退避的记录', () => {
    const now = 10_000_000;
    const policy = {
        accounts: {
            growth: {
                stale: {fails: 1, nextAt: now - 1000, lastAt: now - ACCOUNT_POLICY_STALE_MS - 1},
                backoff: {fails: 2, nextAt: now + 1000, lastAt: now - 1000},
                recent: {fails: 1, nextAt: now - 1000, lastAt: now - 1000}
            }
        },
        tasks: {checkin: {pausedUntil: now + 1000, pauseCount: 1}}
    };
    const changed = pruneExpired(policy, now);
    assert.equal(changed, true);
    assert.equal(policy.accounts.growth.stale, undefined);
    assert.ok(policy.accounts.growth.backoff, '未到期退避记录必须保留');
    assert.ok(policy.accounts.growth.recent, '刚过期的记录不能立即删，否则失败计数丢失');
    assert.ok(policy.tasks.checkin, '任务暂停记录由成功轮清除，不在这里删');
});

test('pruneExpired：全空时删除空桶且无修改时返回 false', () => {
    const now = 10_000_000;
    const policy = {accounts: {growth: {}}};
    assert.equal(pruneExpired(policy, now), true);
    assert.equal(policy.accounts, undefined);
    assert.equal(pruneExpired(policy, now), false);
});

test('localTimeKeys：返回本地日期与两位小时', () => {
    const {dateKey, hourKey} = localTimeKeys(new Date(2026, 11, 5, 9, 30));
    assert.equal(dateKey, '2026-12-05');
    assert.equal(hourKey, '09');
});

test('billing-task.mjs 接入 5A 治理策略（文本契约）', () => {
    const src = readFileSync(join(projectRoot, 'scripts', 'billing-task.mjs'), 'utf8');
    assert.match(src, /jitterDelayMs/);
    assert.match(src, /checkAccountGate/);
    assert.match(src, /checkTaskGate/);
    assert.match(src, /recordTaskRateLimit/);
    assert.match(src, /pruneExpired/);
    assert.match(src, /getSchedulePolicy/);
    assert.match(src, /saveSchedulePolicy/);
    assert.match(src, /CODEBUDDY_SCHEDULE_JITTER_MS/);
    // 既有契约不能丢
    assert.match(src, /checkin/);
    assert.match(src, /growth/);
    assert.match(src, /--wait-arrival/);
});
