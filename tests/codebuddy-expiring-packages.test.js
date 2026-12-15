import test from 'node:test';
import assert from 'node:assert/strict';
import {summarizePackages} from '../src/services/codebuddy/billing.js';

const NOW = new Date(2026, 9, 19, 12, 0, 0);

function pkg({size, remain, daysLeft}) {
    return {
        CycleCapacitySize: String(size),
        CycleCapacityRemain: String(remain),
        PackageName: '积分包',
        CreateTime: String(new Date(2026, 9, 10, 10, 0, 0).getTime()),
        DeductionEndTime: String(NOW.getTime() + daysLeft * 86400000)
    };
}

test('21A: 72 小时内的包进入 expiringPackages，按到期升序，且不混入更远的包', () => {
    const summary = summarizePackages(
        [
            pkg({size: 100, remain: 60, daysLeft: 1}),
            pkg({size: 100, remain: 40, daysLeft: 2}),
            pkg({size: 100, remain: 30, daysLeft: 5}),
            pkg({size: 100, remain: 20, daysLeft: 0.99})
        ],
        NOW
    );
    assert.equal(summary.expiringPackages.length, 3);
    assert.deepEqual(
        summary.expiringPackages.map((p) => p.remain),
        [20, 60, 40]
    );
    // hoursLeft 与 daysLeft 同源
    assert.ok(Math.abs(summary.expiringPackages[0].hoursLeft - 23.76) < 0.1);
});

test('21A: 已过期的包、余额为 0 的包不进临期列表', () => {
    const summary = summarizePackages(
        [
            pkg({size: 100, remain: 50, daysLeft: -1}),
            pkg({size: 100, remain: 0, daysLeft: 1})
        ],
        NOW
    );
    assert.deepEqual(summary.expiringPackages, []);
});

test('21A: 无临期包时返回空数组而不是 undefined', () => {
    const summary = summarizePackages([pkg({size: 100, remain: 100, daysLeft: 30})], NOW);
    assert.deepEqual(summary.expiringPackages, []);
});
