import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {summarizeBenefits, queryCredentialBenefits, BENEFIT_URGENT_DAYS, BENEFIT_CACHE_MS} from '../src/services/codebuddy/billing.js';

const NOW = Date.UTC(2026, 9, 19, 4, 0, 0);

function benefitData({active = true, claimed = false, creditNum = 100, endTime}) {
    return {
        active,
        claimed,
        credit_num: creditNum,
        ...(endTime === undefined ? {} : {end_time: endTime})
    };
}

test('21A 权益：未领取且活动进行中 → claimable，3 天内到期标 urgent', () => {
    const list = summarizeBenefits(
        {
            gift: benefitData({creditNum: 500, endTime: '2026-10-21 12:00:00'})
        },
        NOW
    );
    const gift = list.find((b) => b.kind === 'gift');
    assert.equal(gift.state, 'claimable');
    assert.equal(gift.title, '新人首月赠送');
    assert.equal(gift.creditNum, 500);
    assert.equal(gift.urgent, true);
    assert.ok(gift.daysLeft >= 1 && gift.daysLeft <= BENEFIT_URGENT_DAYS);
});

test('21A 权益：已领取 → state=claimed 且不标 urgent（即使仍在窗口内）', () => {
    const list = summarizeBenefits(
        {
            gift: benefitData({claimed: true, creditNum: 500, endTime: '2026-10-21 12:00:00'})
        },
        NOW
    );
    const gift = list.find((b) => b.kind === 'gift');
    assert.equal(gift.state, 'claimed');
    assert.equal(gift.urgent, false);
});

test('21A 权益：活动未开启（active=false）→ state=expired，不标 urgent', () => {
    const list = summarizeBenefits(
        {
            gift: benefitData({active: false, creditNum: 500, endTime: '2026-10-21 12:00:00'})
        },
        NOW
    );
    const gift = list.find((b) => b.kind === 'gift');
    assert.equal(gift.state, 'expired');
    assert.equal(gift.urgent, false);
});

test('21A 权益：超过 3 天的可领权益不标 urgent', () => {
    const list = summarizeBenefits(
        {
            gift: benefitData({creditNum: 500, endTime: '2026-10-30 12:00:00'})
        },
        NOW
    );
    const gift = list.find((b) => b.kind === 'gift');
    assert.equal(gift.state, 'claimable');
    assert.equal(gift.urgent, false);
    assert.ok(gift.daysLeft > BENEFIT_URGENT_DAYS);
});

test('21A 权益：credit_num 为 0 时不可领', () => {
    const list = summarizeBenefits(
        {
            gift: benefitData({creditNum: 0, endTime: '2026-10-21 12:00:00'})
        },
        NOW
    );
    const gift = list.find((b) => b.kind === 'gift');
    assert.equal(gift.state, 'expired');
    assert.equal(gift.urgent, false);
});

test('21A 权益：两个端点都返回数据时都进入结果', () => {
    const list = summarizeBenefits(
        {
            compensation: benefitData({creditNum: 200, endTime: '2026-10-21 12:00:00'}),
            gift: benefitData({creditNum: 300, endTime: '2026-11-30 12:00:00'})
        },
        NOW
    );
    assert.equal(list.length, 2);
    assert.deepEqual(list.map((b) => b.kind).sort(), ['compensation', 'gift']);
});

test('21A 权益：queryCredentialBenefits 走无 /v2 前缀路径，并带 30 分钟缓存', async () => {
    const seen = [];
    const server = createServer((req, res) => {
        seen.push(req.url);
        const path = req.url;
        if (path === '/billing/meter/compensation-status') {
            res.writeHead(200, {'Content-Type': 'application/json'});
            res.end(JSON.stringify({code: 0, data: {active: true, claimed: false, credit_num: 200, end_time: '2026-10-21 12:00:00'}}));
            return;
        }
        if (path === '/billing/meter/check-gift-claimed') {
            res.writeHead(200, {'Content-Type': 'application/json'});
            res.end(JSON.stringify({code: 0, data: {active: true, claimed: false, credit_num: 500, end_time: '2026-10-21 12:00:00'}}));
            return;
        }
        res.writeHead(404, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({code: 404}));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    try {
        const cred = {bearer_token: 'tok', user_id: 'u-benefit-test', base_url: baseUrl};
        const first = await queryCredentialBenefits(cred, {now: NOW, useCache: false});
        assert.deepEqual(seen.sort(), ['/billing/meter/check-gift-claimed', '/billing/meter/compensation-status']);
        assert.equal(first.benefits.length, 2);
        assert.ok(first.benefits.every((b) => b.state === 'claimable' && b.urgent));

        // 第二次命中缓存，不再发请求（缓存 TTL 内）
        seen.length = 0;
        const second = await queryCredentialBenefits(cred, {now: NOW + 1000});
        assert.equal(seen.length, 0);
        assert.deepEqual(second.benefits.map((b) => b.kind), first.benefits.map((b) => b.kind));

        // 超过缓存 TTL 后重新请求
        await queryCredentialBenefits(cred, {now: NOW + BENEFIT_CACHE_MS + 1});
        assert.equal(seen.length, 2);
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
});
