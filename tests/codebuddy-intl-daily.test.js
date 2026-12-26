import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtempSync, mkdirSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

import {TenantTokenManager} from '../src/services/codebuddy/tenant-token-manager.js';
import {credentialStore} from '../src/services/codebuddy/credential-store.js';
import {
    isIntl,
    intlOriginFor,
    uidFromToken,
    isAccountRestricted,
    isUnapprovedChannel,
    claimLabel,
    detectIntlActivity,
    claimIntlDaily,
    performIntlDaily
} from '../src/services/codebuddy/billing-intl.js';
import {performCheckin, checkinAllDomestic, queryAllBillingStatus, getIntlCredentials} from '../src/services/codebuddy/billing.js';

function fakeJwt(sub) {
    const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
    return `${b64({alg: 'none'})}.${b64({sub})}.sig`;
}

function intlCred(origin, userId = 'u-intl', extra = {}) {
    // domain 保留真实国际站域名（决定 isIntl / 签到分派），base_url 指向本地 mock（决定请求落点）
    return {
        bearer_token: fakeJwt(userId),
        user_id: userId,
        domain: 'www.workbuddy.ai',
        base_url: origin,
        ...extra
    };
}

async function withMock(routes, run) {
    const seen = [];
    const server = createServer((req, res) => {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
            let json = null;
            try { json = body ? JSON.parse(body) : null; } catch { json = body; }
            const key = `${req.method} ${req.url}`;
            seen.push({method: req.method, url: req.url, headers: req.headers, body: json});
            const handler = routes[key];
            if (!handler) {
                res.writeHead(404, {'Content-Type': 'application/json'});
                res.end(JSON.stringify({code: 404, msg: 'not found'}));
                return;
            }
            const out = handler({headers: req.headers, body: json}) || {};
            const status = out.status || 200;
            const payload = out.body !== undefined ? out.body : out;
            res.writeHead(status, {'Content-Type': out.contentType || 'application/json'});
            res.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
        });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const dir = mkdtempSync(join(tmpdir(), 'cb-intl-'));
    mkdirSync(join(dir, 'credentials'), {recursive: true});
    const originalTm = credentialStore.tokenManager;
    try {
        return await run({origin, seen, dir});
    } finally {
        credentialStore.tokenManager = originalTm;
        await new Promise((resolve) => server.close(resolve));
        rmSync(dir, {recursive: true, force: true});
    }
}

function statusRoutes(overrides = {}) {
    return {
        'POST /billing/meter/checkin-activity-status': () => ({code: 0, data: {active: true, today_checked_in: false}}),
        'POST /v2/billing/meter/daily-checkin': () => ({code: 0, data: {credit: 50}}),
        ...overrides
    };
}

test('isIntl / intlOriginFor：codebuddy.ai 与 workbuddy.ai 都识别为国际站', () => {
    assert.equal(isIntl({domain: 'www.codebuddy.ai'}), true);
    assert.equal(isIntl({base_url: 'https://www.workbuddy.ai'}), true);
    assert.equal(isIntl({domain: 'www.codebuddy.cn'}), false);
    assert.equal(intlOriginFor({base_url: 'https://www.codebuddy.ai/v1'}), 'https://www.codebuddy.ai');
    assert.equal(intlOriginFor({domain: 'www.workbuddy.ai'}), 'https://www.workbuddy.ai');
});

test('uidFromToken 从 JWT sub 取用户标识', () => {
    assert.equal(uidFromToken(fakeJwt('abc123')), 'abc123');
    assert.equal(uidFromToken('not-a-jwt'), '');
    assert.equal(uidFromToken(''), '');
});

test('风控判定：11140 / 11-128 识别', () => {
    assert.equal(isAccountRestricted(403, {code: 11140}), true);
    assert.equal(isAccountRestricted(403, 'request illegal'), true);
    assert.equal(isAccountRestricted(403, {code: 403, msg: 'other'}), false);
    assert.equal(isUnapprovedChannel(400, {code: '11-128'}), true);
    assert.equal(isUnapprovedChannel(400, 'illegal api invocation from an unapproved channel'), true);
    assert.equal(claimLabel(41000, ''), '活动未开始或已结束');
    assert.equal(claimLabel(401, ''), '登录状态失效，请重新登录');
});

test('detectIntlActivity 解析 active / today_checked_in / 未开放', async () => {
    await withMock(statusRoutes(), async ({origin}) => {
        const cred = intlCred(origin);
        const st = await detectIntlActivity(cred);
        assert.deepEqual({available: st.available, active: st.active, checked: st.checked}, {available: true, active: true, checked: false});
    });
    await withMock(statusRoutes({
        'POST /billing/meter/checkin-activity-status': () => ({status: 404, body: {code: 404, msg: 'not found'}})
    }), async ({origin}) => {
        const st = await detectIntlActivity(intlCred(origin));
        assert.equal(st.available, false);
        assert.match(st.note, /活动未开放/);
    });
});

test('claimIntlDaily：成功带积分数；重复领取按已完成；活动结束报可读文案', async () => {
    await withMock(statusRoutes(), async ({origin}) => {
        const r = await claimIntlDaily(intlCred(origin));
        assert.equal(r.ok, true);
        assert.equal(r.credit, 50);
        assert.match(r.message, /\+50/);
    });
    await withMock(statusRoutes({
        'POST /v2/billing/meter/daily-checkin': () => ({status: 400, body: {code: 400, msg: '今日已签到'}})
    }), async ({origin}) => {
        const r = await claimIntlDaily(intlCred(origin));
        assert.equal(r.ok, true);
        assert.equal(r.message, '今日已领取');
    });
    await withMock(statusRoutes({
        'POST /v2/billing/meter/daily-checkin': () => ({status: 200, body: {code: 41000, msg: 'activity ended'}})
    }), async ({origin}) => {
        const r = await claimIntlDaily(intlCred(origin));
        assert.equal(r.ok, false);
        assert.equal(r.message, '活动未开始或已结束');
    });
});

test('performIntlDaily：活动开放未领取时只探测并领取，不代报活跃', async () => {
    await withMock(statusRoutes(), async ({origin, seen}) => {
        const r = await performIntlDaily(intlCred(origin));
        assert.equal(r.checked, true);
        assert.equal(r.claimOk, true);
        assert.equal(r.dailyCredit, 50);
        assert.equal(r.message, '领取成功 +50');
        assert.ok(seen.some((s) => s.url === '/v2/billing/meter/daily-checkin'));
        assert.equal(seen.some((s) => s.url === '/v2/report'), false);
        assert.equal(seen.some((s) => s.url === '/v2/chat/completions'), false);
        assert.equal(seen.some((s) => s.url === '/console/as/conversations/'), false);
        assert.equal(seen.some((s) => s.url === '/activity/growth/streak'), false);
    });
});

test('performIntlDaily：活动未开放时不领取，也不报活跃', async () => {
    await withMock(statusRoutes({
        'POST /billing/meter/checkin-activity-status': () => ({status: 200, body: {code: 0, data: {active: false, today_checked_in: false}}})
    }), async ({origin, seen}) => {
        const r = await performIntlDaily(intlCred(origin));
        assert.equal(r.checked, false);
        assert.equal(r.claimOk, false);
        assert.equal(seen.some((s) => s.url === '/v2/billing/meter/daily-checkin'), false);
        assert.equal(r.message, '活动已关闭');
        assert.equal(seen.some((s) => s.url === '/v2/report'), false);
    });
});

test('performIntlDaily：账号受限 11140 后停止后续请求', async () => {
    await withMock(statusRoutes({
        'POST /v2/billing/meter/daily-checkin': () => ({status: 403, body: {code: 11140, msg: 'account restricted'}})
    }), async ({origin, seen}) => {
        const r = await performIntlDaily(intlCred(origin));
        assert.equal(r.risk, 'restricted');
        assert.equal(seen.some((s) => s.url === '/v2/report'), false);
    });
});

test('performCheckin 分派：国际站走国际链路，企业站仍拒绝', async () => {
    await withMock(statusRoutes(), async ({origin}) => {
        const r = await performCheckin(intlCred(origin));
        assert.equal(r.checked, true);
    });
    await assert.rejects(
        () => performCheckin({bearer_token: 't', domain: 'unknown.example.com'}),
        /仅支持国内站账号签到/
    );
});

test('getIntlCredentials 只取国际站非企业凭证', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cb-intl-creds-'));
    const originalTm = credentialStore.tokenManager;
    try {
        mkdirSync(join(dir, 'credentials'), {recursive: true});
        const {writeFileSync} = await import('node:fs');
        writeFileSync(join(dir, 'credentials', 'a.json'), JSON.stringify({bearer_token: 't', user_id: 'u1', domain: 'www.workbuddy.ai', base_url: 'https://www.workbuddy.ai'}));
        writeFileSync(join(dir, 'credentials', 'b.json'), JSON.stringify({bearer_token: 't', user_id: 'u2', domain: 'www.codebuddy.cn', base_url: 'https://www.codebuddy.cn'}));
        writeFileSync(join(dir, 'credentials', 'c.json'), JSON.stringify({bearer_token: 't', user_id: 'u3', domain: 'www.codebuddy.ai', enterprise_id: 'e'}));
        credentialStore.tokenManager = new TenantTokenManager(dir);
        const list = getIntlCredentials();
        assert.deepEqual(list.map((c) => c.user_id), ['u1']);
    } finally {
        credentialStore.tokenManager = originalTm;
        rmSync(dir, {recursive: true, force: true});
    }
});

test('queryAllBillingStatus：国际站 supportsCheckin 且查国际签到状态', async () => {
    const {writeFileSync, readFileSync} = await import('node:fs');
    await withMock(statusRoutes({
        'POST /v2/billing/meter/get-user-resource': () => ({code: 0, data: {Response: {Data: {Accounts: [], TotalCount: 0}}}})
    }), async ({origin, dir}) => {
        writeFileSync(join(dir, 'credentials', 'i.json'), JSON.stringify({...intlCred(origin, 'u-i'), user_id: 'u-i'}));
        credentialStore.tokenManager = new TenantTokenManager(dir);
        const list = await queryAllBillingStatus();
        const entry = list.find((e) => e.userId === 'u-i');
        assert.ok(entry, '应包含国际站账号');
        assert.equal(entry.supportsCheckin, true);
        assert.equal(entry.realm, 'intl');
    });
});

test('checkinAllDomestic：国际站今日已签则跳过，不调用签到也不报活跃', async () => {
    const {writeFileSync, readFileSync, existsSync, unlinkSync} = await import('node:fs');
    const stateFile = join(process.cwd(), '.codebuddy', 'billing_state.json');
    const backup = existsSync(stateFile) ? readFileSync(stateFile, 'utf8') : null;
    await withMock(statusRoutes(), async ({origin, dir, seen}) => {
        writeFileSync(join(dir, 'credentials', 'i.json'), JSON.stringify(intlCred(origin, 'u-i')));
        credentialStore.tokenManager = new TenantTokenManager(dir);
        const today = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
        mkdirSync(join(process.cwd(), '.codebuddy'), {recursive: true});
        writeFileSync(stateFile, JSON.stringify({
            'u-i': {checkinDate: today}
        }));
        const res = await checkinAllDomestic({force: true});
        assert.equal(res.length, 1);
        assert.equal(res[0].checked, true);
        assert.match(res[0].message, /今日已签到/);
        assert.equal(seen.length, 0);
        const state = JSON.parse(readFileSync(stateFile, 'utf8'));
        assert.equal(state['u-i'].checkinDate, today);
        assert.equal(state['u-i'].intlActivityDate, undefined);
    });
    if (backup === null) {
        if (existsSync(stateFile)) unlinkSync(stateFile);
    } else {
        writeFileSync(stateFile, backup);
    }
});

test('performIntlDaily：11140 命中后把凭证管理器里的对应账号硬禁用', async () => {
    const {writeFileSync} = await import('node:fs');
    await withMock(statusRoutes({
        'POST /v2/billing/meter/daily-checkin': () => ({status: 403, body: {code: 11140, msg: 'request illegal'}})
    }), async ({origin, dir}) => {
        const cred = intlCred(origin, 'u-restricted');
        writeFileSync(join(dir, 'credentials', 'r.json'), JSON.stringify(cred));
        const tm = new TenantTokenManager(dir);
        credentialStore.tokenManager = tm;
        const r = await performIntlDaily(cred);
        assert.equal(r.risk, 'restricted');
        assert.equal(tm.isAccountRestricted(0), true);
        assert.match(tm.accountRestrictions.get(0).reason, /11140|受限/);
    });
});

