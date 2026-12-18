import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtempSync, mkdirSync, rmSync, writeFileSync, readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

// 所有状态文件都落在临时目录：billing_state.json 与 credentials 都按 process.cwd() 解析
const ORIGINAL_CWD = process.cwd();
const ROOT = mkdtempSync(join(tmpdir(), 'cb-credits-guard-'));
process.chdir(ROOT);
process.env.CODEBUDDY_CREDS_DIR = '.codebuddy';
mkdirSync(join(ROOT, '.codebuddy', 'credentials'), {recursive: true});

const ORIGINAL_FLOOR = process.env.CODEBUDDY_INTL_CREDIT_FLOOR;
const ORIGINAL_WATCH = process.env.CODEBUDDY_INTL_CREDIT_WATCH;
process.env.CODEBUDDY_INTL_CREDIT_FLOOR = '5';
delete process.env.CODEBUDDY_INTL_CREDIT_WATCH;

const {credentialStore} = await import('../src/services/codebuddy/credential-store.js');
const {routeCodebuddyRequest} = await import('../src/routes/codebuddy.js');
const {upstreamErrorStatus} = await import('../src/services/codebuddy/api.js');
const {
    isModelBillable,
    isCredentialBlocked,
    maybeCalibrate,
    calibrateForRequest,
    calibrateForModel,
    noteCreditsUpdated,
    recordSpend,
    ensurePricing,
    isIntlCreditsProtectionEnabled,
    setIntlCreditsProtectionEnabled
} = await import('../src/services/codebuddy/credits-guard.js');
const {loadBillingState} = await import('../src/services/codebuddy/billing-state.js');

const STATE_FILE = join(ROOT, '.codebuddy', 'billing_state.json');

const SEED_MODELS = [
    {id: 'deepseek-v4.1-flash', name: 'Flash', credits: 'x0 credits'},
    {id: 'deepseek-v4.1-flash-sg', name: 'Flash SG', credits: 'x1 credits'},
    {id: 'glm-5.3', name: 'GLM', credits: 'x0.5 credits'},
    {id: 'mystery-model', name: 'Mystery'}
];

function fakeJwt(sub) {
    const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
    return `${b64({alg: 'none'})}.${b64({sub})}.sig`;
}

function intlCred(origin, userId) {
    return {
        bearer_token: fakeJwt(userId),
        user_id: userId,
        domain: 'www.workbuddy.ai',
        base_url: origin
    };
}

function cnCred(origin, userId) {
    return {
        bearer_token: fakeJwt(userId),
        user_id: userId,
        domain: 'www.codebuddy.cn',
        base_url: origin
    };
}

function setState(state) {
    writeFileSync(STATE_FILE, JSON.stringify(state), 'utf8');
}

function pkg(remain) {
    const now = new Date().getTime();
    return {
        CycleCapacitySize: '100',
        CycleCapacityRemain: String(remain),
        CycleCapacityUsed: String(100 - remain),
        CreateTime: String(now),
        DeductionEndTime: String(now + 30 * 86400000),
        PackageName: 'test-pack'
    };
}

function billingBody(available) {
    return {code: 0, data: {Response: {Data: {Accounts: [pkg(available)], TotalCount: '1'}}}};
}

function sendJson(res, body, status = 200) {
    res.writeHead(status, {'Content-Type': 'application/json'});
    res.end(JSON.stringify(body));
}

function sse(res, model = 'glm-5.3') {
    res.writeHead(200, {'Content-Type': 'text/event-stream'});
    res.write(`data: ${JSON.stringify({id: 'chatcmpl-test', model, choices: [{index: 0, delta: {content: 'hello'}, finish_reason: null}]})}\n\n`);
    res.write(`data: ${JSON.stringify({id: 'chatcmpl-test', model, choices: [{index: 0, delta: {}, finish_reason: 'stop'}], usage: {prompt_tokens: 1, completion_tokens: 1, total_tokens: 2}})}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
}

async function withServer(handler, run) {
    const requests = [];
    const server = createServer((req, res) => {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', async () => {
            let json = null;
            try {
                json = body ? JSON.parse(body) : null;
            } catch {
                json = body;
            }
            requests.push({method: req.method, url: req.url, body: json});
            try {
                await handler(req, res, json, requests);
            } catch (err) {
                if (!res.headersSent) res.writeHead(500, {'Content-Type': 'application/json'});
                if (!res.writableEnded) res.end(JSON.stringify({code: 500, message: String(err)}));
            }
        });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    try {
        return await run({origin, requests});
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
}

function countBillingRequests(requests) {
    return requests.filter((r) => r.url === '/v2/billing/meter/get-user-resource').length;
}

// 预置国际站定价缓存（credits-guard 的 ensurePricing 有 10 分钟 TTL，整个测试文件共用一份）
await withServer(
    async (req, res) => {
        if (req.url === '/v3/config') {
            sendJson(res, {data: {models: SEED_MODELS}});
            return;
        }
        sendJson(res, {code: 404, msg: 'not found'}, 404);
    },
    async ({origin}) => {
        await ensurePricing(intlCred(origin, 'u-seed'));
    }
);

function loadCreds(files) {
    const credDir = join(ROOT, '.codebuddy', 'credentials');
    for (const f of readdirSync(credDir)) rmSync(join(credDir, f), {force: true});
    const now = Math.floor(Date.now() / 1000);
    for (const [name, data] of Object.entries(files)) {
        writeFileSync(
            join(credDir, name),
            JSON.stringify({created_at: now, expires_in: 999999, ...data}),
            'utf8'
        );
    }
    const tm = credentialStore.getTokenManager();
    tm.credentials = [];
    tm.disabledIndexes = [];
    tm.rateLimitedIndexes?.clear?.();
    tm.priorityOrder = [];
    tm.loadAllTokens();
    return tm;
}

function postRoute(body) {
    return new Promise((resolve) => {
        const payload = JSON.stringify(body);
        let statusCode = 200;
        let data = '';
        const req = {
            method: 'POST',
            url: '/codebuddy/v1/chat/completions',
            headers: {
                host: '127.0.0.1',
                'content-type': 'application/json',
                'content-length': Buffer.byteLength(payload)
            },
            socket: {remoteAddress: '127.0.0.1'},
            [Symbol.asyncIterator]: async function* () {
                yield Buffer.from(payload);
            }
        };
        const res = {
            writeHead(status) {
                statusCode = status;
            },
            write(chunk) {
                data += chunk;
                return true;
            },
            end(chunk = '') {
                data += chunk;
                resolve({statusCode, body: data});
            },
            destroyed: false
        };
        Promise.resolve(routeCodebuddyRequest(req, res)).catch((err) => {
            resolve({statusCode: 500, body: String(err.message)});
        });
    });
}

test.after(() => {
    if (ORIGINAL_FLOOR === undefined) delete process.env.CODEBUDDY_INTL_CREDIT_FLOOR;
    else process.env.CODEBUDDY_INTL_CREDIT_FLOOR = ORIGINAL_FLOOR;
    if (ORIGINAL_WATCH === undefined) delete process.env.CODEBUDDY_INTL_CREDIT_WATCH;
    else process.env.CODEBUDDY_INTL_CREDIT_WATCH = ORIGINAL_WATCH;
    process.chdir(ORIGINAL_CWD);
    rmSync(ROOT, {recursive: true, force: true});
});

test('isModelBillable：精确 id 匹配，免费 / 计费 / 未知三态', () => {
    assert.equal(isModelBillable('intl', 'deepseek-v4.1-flash'), false);
    assert.equal(isModelBillable('intl', 'deepseek-v4.1-flash-sg'), true);
    assert.equal(isModelBillable('intl', 'glm-5.3'), true);
    assert.equal(isModelBillable('intl', 'mystery-model'), null);
    assert.equal(isModelBillable('intl', 'not-in-list'), null);
    assert.equal(isModelBillable('intl', 'deepseek-v4.1-flash-sg-extra'), null);
    assert.equal(isModelBillable('cn', 'glm-5.3'), null);
});

test('isCredentialBlocked：余额 <= 阈值才拦计费模型，免费与未知放行', () => {
    process.env.CODEBUDDY_INTL_CREDIT_FLOOR = '5';
    delete process.env.CODEBUDDY_INTL_CREDIT_WATCH;
    const cred = intlCred('http://127.0.0.1:1', 'u-block');
    const now = Date.now();

    setState({[cred.user_id]: {available: 5, creditsUpdated: now}});
    assert.equal(isCredentialBlocked(cred, 'glm-5.3'), true);
    assert.equal(isCredentialBlocked(cred, 'deepseek-v4.1-flash'), false);
    assert.equal(isCredentialBlocked(cred, 'mystery-model'), false);
    assert.equal(isCredentialBlocked(cred, 'not-in-list'), false);

    setState({[cred.user_id]: {available: 5.01, creditsUpdated: now}});
    assert.equal(isCredentialBlocked(cred, 'glm-5.3'), false);

    setState({[cred.user_id]: {available: 0, creditsUpdated: now}});
    assert.equal(isCredentialBlocked(cred, 'glm-5.3'), true);

    // 无快照：放行，等首请求校准
    setState({});
    assert.equal(isCredentialBlocked(cred, 'glm-5.3'), false);

    // 国内站不受影响
    const cn = cnCred('http://127.0.0.1:1', 'u-cn-block');
    setState({[cn.user_id]: {available: 0, creditsUpdated: now}});
    assert.equal(isCredentialBlocked(cn, 'glm-5.3'), false);

    // 阈值设 0 关闭保护
    process.env.CODEBUDDY_INTL_CREDIT_FLOOR = '0';
    setState({[cred.user_id]: {available: 0, creditsUpdated: now}});
    assert.equal(isCredentialBlocked(cred, 'glm-5.3'), false);
    process.env.CODEBUDDY_INTL_CREDIT_FLOOR = '5';
});

test('maybeCalibrate：无快照先校准，校准后快照新鲜不再查', async () => {
    setState({});
    await withServer(
        async (req, res) => {
            if (req.url === '/v2/billing/meter/get-user-resource') {
                sendJson(res, billingBody(100));
                return;
            }
            sendJson(res, {code: 404}, 404);
        },
        async ({origin, requests}) => {
            const cred = intlCred(origin, 'u-cal-first');
            await maybeCalibrate(cred);
            assert.equal(countBillingRequests(requests), 1);
            const rec = loadBillingState()[cred.user_id];
            assert.equal(rec.available, 100);
            assert.ok(rec.creditsUpdated > 0);

            await maybeCalibrate(cred);
            assert.equal(countBillingRequests(requests), 1);
        }
    );
});

test('maybeCalibrate：快照超过 1 小时重新校准；<= 阈值不再查', async () => {
    await withServer(
        async (req, res) => {
            if (req.url === '/v2/billing/meter/get-user-resource') {
                sendJson(res, billingBody(100));
                return;
            }
            sendJson(res, {code: 404}, 404);
        },
        async ({origin, requests}) => {
            const stale = intlCred(origin, 'u-cal-stale');
            setState({[stale.user_id]: {available: 100, creditsUpdated: Date.now() - 3600001}});
            await maybeCalibrate(stale);
            assert.equal(countBillingRequests(requests), 1);

            const low = intlCred(origin, 'u-cal-low');
            setState({...loadBillingState(), [low.user_id]: {available: 3, creditsUpdated: Date.now()}});
            await maybeCalibrate(low);
            assert.equal(countBillingRequests(requests), 1);
        }
    );
});

test('maybeCalibrate：观察区按 8~12s 节流校准', async () => {
    await withServer(
        async (req, res) => {
            if (req.url === '/v2/billing/meter/get-user-resource') {
                sendJson(res, billingBody(10));
                return;
            }
            sendJson(res, {code: 404}, 404);
        },
        async ({origin, requests}) => {
            const realNow = Date.now;
            let fakeNow = 1_700_000_000_000;
            Date.now = () => fakeNow;
            try {
                const cred = intlCred(origin, 'u-cal-watch');
                setState({[cred.user_id]: {available: 10, creditsUpdated: fakeNow}});

                await maybeCalibrate(cred);
                assert.equal(countBillingRequests(requests), 1);

                fakeNow += 5000;
                await maybeCalibrate(cred);
                assert.equal(countBillingRequests(requests), 1, '5s 内不应再次校准');

                fakeNow += 8000;
                await maybeCalibrate(cred);
                assert.equal(countBillingRequests(requests), 2, '13s 后应再次校准');
            } finally {
                Date.now = realNow;
            }
        }
    );
});

test('maybeCalibrate：观察区上限默认是阈值的 3 倍', async () => {
    process.env.CODEBUDDY_INTL_CREDIT_FLOOR = '10';
    delete process.env.CODEBUDDY_INTL_CREDIT_WATCH;
    try {
        await withServer(
            async (req, res) => {
                if (req.url === '/v2/billing/meter/get-user-resource') {
                    sendJson(res, billingBody(10));
                    return;
                }
                sendJson(res, {code: 404}, 404);
            },
            async ({origin, requests}) => {
                const inWatch = intlCred(origin, 'u-watch-20');
                const outWatch = intlCred(origin, 'u-watch-31');
                const now = Date.now();
                setState({
                    [inWatch.user_id]: {available: 20, creditsUpdated: now},
                    [outWatch.user_id]: {available: 31, creditsUpdated: now}
                });
                await maybeCalibrate(inWatch);
                assert.equal(countBillingRequests(requests), 1);
                await maybeCalibrate(outWatch);
                assert.equal(countBillingRequests(requests), 1, '31 > 10*3，不应进入观察区');
            }
        );
    } finally {
        process.env.CODEBUDDY_INTL_CREDIT_FLOOR = '5';
    }
});

test('查询失败保守拦截，noteCreditsUpdated 清失败标记后恢复', async () => {
    await withServer(
        async (req, res) => {
            if (req.url === '/v2/billing/meter/get-user-resource') {
                sendJson(res, {code: 1, msg: 'boom'}, 500);
                return;
            }
            sendJson(res, {code: 404}, 404);
        },
        async ({origin, requests}) => {
            const cred = intlCred(origin, 'u-cal-fail');
            setState({[cred.user_id]: {available: 100, creditsUpdated: Date.now() - 3600001}});
            await maybeCalibrate(cred);
            assert.equal(countBillingRequests(requests), 1);
            assert.equal(isCredentialBlocked(cred, 'glm-5.3'), true, '查询失败应保守拦截');

            await maybeCalibrate(cred);
            assert.equal(countBillingRequests(requests), 1, '失败后 10s 内不重试');

            // 模拟面板刷新：写入新鲜快照并通知
            setState({[cred.user_id]: {available: 100, creditsUpdated: Date.now()}});
            noteCreditsUpdated(cred.user_id, {available: 100});
            assert.equal(isCredentialBlocked(cred, 'glm-5.3'), false);
            await maybeCalibrate(cred);
            assert.equal(countBillingRequests(requests), 1);
        }
    );
});

test('calibrateForRequest：免费模型不校准余额，计费模型校准；按作用域过滤', async () => {
    await withServer(
        async (req, res) => {
            if (req.url === '/v2/billing/meter/get-user-resource') {
                sendJson(res, billingBody(100));
                return;
            }
            sendJson(res, {code: 404}, 404);
        },
        async ({origin, requests}) => {
            const cred = intlCred(origin, 'u-cal-free');
            setState({});

            await calibrateForRequest({entries: [{data: cred}], model: 'deepseek-v4.1-flash'});
            assert.equal(countBillingRequests(requests), 0);
            assert.equal(loadBillingState()[cred.user_id], undefined);

            await calibrateForRequest({entries: [{data: cred}], model: 'glm-5.3'});
            assert.equal(countBillingRequests(requests), 1);
            assert.equal(loadBillingState()[cred.user_id].available, 100);

            await calibrateForModel({data: cred}, 'glm-5.3');
            assert.equal(countBillingRequests(requests), 1, '新鲜且不在观察区，不重复校准');

            const scoped = intlCred(origin, 'u-cal-scope');
            await calibrateForRequest({
                entries: [{filePath: join(ROOT, '.codebuddy', 'credentials', 'other.json'), data: scoped}],
                model: 'glm-5.3',
                allowedFilenames: ['allowed.json']
            });
            assert.equal(countBillingRequests(requests), 1);
            assert.equal(loadBillingState()[scoped.user_id], undefined);
        }
    );
});

test('recordSpend：按实际消耗扣减，最低为 0；扣进观察区后下次可校准', async () => {
    setState({});
    const now = Date.now();
    setState({
        'u-spend': {available: 10, creditsUpdated: now},
        'u-spend-watch': {available: 20, creditsUpdated: now}
    });
    recordSpend('u-spend', 3.5);
    assert.equal(loadBillingState()['u-spend'].available, 6.5);
    recordSpend('u-spend', 100);
    assert.equal(loadBillingState()['u-spend'].available, 0);
    recordSpend('u-spend', 0);
    assert.equal(loadBillingState()['u-spend'].available, 0);
    recordSpend('u-missing', 5);
    assert.equal(loadBillingState()['u-missing'], undefined);

    recordSpend('u-spend-watch', 6);
    assert.equal(loadBillingState()['u-spend-watch'].available, 14);
    await withServer(
        async (req, res) => {
            if (req.url === '/v2/billing/meter/get-user-resource') {
                sendJson(res, billingBody(14));
                return;
            }
            sendJson(res, {code: 404}, 404);
        },
        async ({origin, requests}) => {
            await maybeCalibrate(intlCred(origin, 'u-spend-watch'));
            assert.equal(countBillingRequests(requests), 1);
        }
    );
});

test('recordDailyUsage：国际站实际 credit 扣减本地账本，国内站不扣', () => {
    setState({'u-daily': {available: 20, creditsUpdated: Date.now()}});
    const tm = credentialStore.tokenManager;
    const originalCreds = tm.credentials;
    tm.credentials = [
        {filePath: join(ROOT, '.codebuddy', 'credentials', 'daily.json'), data: {user_id: 'u-daily'}}
    ];
    try {
        credentialStore.recordDailyUsage(10, 10, 0, 4.5, 'intl', 'glm-5.3', 'daily.json');
        assert.equal(loadBillingState()['u-daily'].available, 15.5);
        credentialStore.recordDailyUsage(10, 10, 0, 4.5, 'cn', 'glm-5.3', 'daily.json');
        assert.equal(loadBillingState()['u-daily'].available, 15.5);
    } finally {
        tm.credentials = originalCreds;
    }
});

test('upstreamErrorStatus：路由层本地 status 原样透传', () => {
    assert.equal(upstreamErrorStatus(Object.assign(new Error('积分保护'), {status: 503})), 503);
    assert.equal(upstreamErrorStatus(Object.assign(new Error('x'), {status: 429})), 429);
    assert.equal(upstreamErrorStatus(new Error('boom')), 500);
    assert.equal(upstreamErrorStatus(Object.assign(new Error('x'), {status: 600})), 500);
});

test('路由集成：国际站低余额拦计费模型 503，免费模型放行 200', async () => {
    await withServer(
        async (req, res) => {
            if (req.url === '/v2/chat/completions') {
                sse(res);
                return;
            }
            if (req.url === '/v2/billing/meter/get-user-resource') {
                sendJson(res, billingBody(100));
                return;
            }
            if (req.url === '/v3/config') {
                sendJson(res, {data: {models: SEED_MODELS}});
                return;
            }
            sendJson(res, {code: 404}, 404);
        },
        async ({origin}) => {
            const cred = intlCred(origin, 'u-route-low');
            loadCreds({'intl-low.json': cred});
            setState({[cred.user_id]: {available: 3, creditsUpdated: Date.now()}});

            const blocked = await postRoute({
                model: 'glm-5.3',
                stream: false,
                messages: [{role: 'user', content: 'hi'}]
            });
            assert.equal(blocked.statusCode, 503, blocked.body.slice(0, 300));
            assert.match(blocked.body, /积分保护/);

            const free = await postRoute({
                model: 'deepseek-v4.1-flash',
                stream: false,
                messages: [{role: 'user', content: 'hi'}]
            });
            assert.equal(free.statusCode, 200, free.body.slice(0, 300));
            assert.match(free.body, /hello/);
        }
    );
});

test('余额恢复后解除 balance 冷却：noteCreditsUpdated 高于阈值才解除，不误伤其他冷却', async () => {
    const cred = intlCred('http://127.0.0.1:1', 'u-balance-refresh');
    const tm = loadCreds({'intl-balance.json': cred});
    tm.rateLimitedIndexes.set(0, {expiry: Date.now() + 3600000, reason: 'balance'});
    assert.equal(tm.isRateLimited(0), true);

    // 余额仍 <= 阈值：不解除
    setState({[cred.user_id]: {available: 3, creditsUpdated: Date.now()}});
    noteCreditsUpdated(cred.user_id, {available: 3});
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(tm.isRateLimited(0), true, '余额未回到阈值之上时不应解除冷却');

    // 面板刷新后余额回到阈值之上：解除 balance 冷却
    setState({[cred.user_id]: {available: 75, creditsUpdated: Date.now()}});
    noteCreditsUpdated(cred.user_id, {available: 75});
    for (let i = 0; i < 20 && tm.isRateLimited(0); i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(tm.isRateLimited(0), false, '余额恢复到阈值之上后应解除 balance 冷却');
});

test('maybeCalibrate 成功确认余额恢复后解除 balance 冷却', async () => {
    await withServer(
        async (req, res) => {
            if (req.url === '/v2/billing/meter/get-user-resource') {
                sendJson(res, billingBody(75));
                return;
            }
            sendJson(res, {code: 404}, 404);
        },
        async ({origin}) => {
            const cred = intlCred(origin, 'u-balance-cal');
            const tm = loadCreds({'intl-balance-cal.json': cred});
            tm.rateLimitedIndexes.set(0, {expiry: Date.now() + 3600000, reason: 'balance'});
            setState({[cred.user_id]: {available: 100, creditsUpdated: Date.now() - 3600001}});
            await maybeCalibrate(cred);
            for (let i = 0; i < 20 && tm.isRateLimited(0); i++) await new Promise((r) => setTimeout(r, 10));
            assert.equal(tm.isRateLimited(0), false, '校准确认余额恢复后应解除 balance 冷却');
            assert.equal(loadBillingState()[cred.user_id].available, 75);
        }
    );
});

test('积分保护开关：默认开启，关闭后不拦截、不校准，重新开启恢复拦截，且持久化到 billing_state._config', async () => {
    process.env.CODEBUDDY_INTL_CREDIT_FLOOR = '5';
    delete process.env.CODEBUDDY_INTL_CREDIT_WATCH;
    const cred = intlCred('http://127.0.0.1:1', 'u-switch');
    const now = Date.now();
    setState({[cred.user_id]: {available: 3, creditsUpdated: now}});

    // 缺省（没有 _config）视为开启
    assert.equal(isIntlCreditsProtectionEnabled(), true);
    assert.equal(isCredentialBlocked(cred, 'glm-5.3'), true);

    // 关闭：写盘持久化，低余额计费模型不再被拦
    setIntlCreditsProtectionEnabled(false);
    assert.equal(isIntlCreditsProtectionEnabled(), false);
    assert.equal(loadBillingState()._config.intlCreditsProtection, false);
    assert.equal(loadBillingState()[cred.user_id].available, 3, '只改 _config，不动账号余额快照');
    assert.equal(isCredentialBlocked(cred, 'glm-5.3'), false);

    // 关闭期间，校准入口全部短路：不发余额查询
    await withServer(
        async (req, res) => {
            sendJson(res, billingBody(100));
        },
        async ({origin, requests}) => {
            const c = intlCred(origin, 'u-switch-cal');
            // 余额快照过期，正常情况下会触发校准
            await maybeCalibrate(c);
            await calibrateForRequest({entries: [{data: c}], model: 'glm-5.3'});
            await calibrateForModel({data: c}, 'glm-5.3');
            assert.equal(countBillingRequests(requests), 0, '关闭后不应向上游查询余额');
        }
    );

    // 重新开启：持久化并恢复拦截
    setIntlCreditsProtectionEnabled(true);
    assert.equal(isIntlCreditsProtectionEnabled(), true);
    assert.equal(loadBillingState()._config.intlCreditsProtection, true);
    assert.equal(isCredentialBlocked(cred, 'glm-5.3'), true);

    // 面板开关无法覆盖环境变量设 0：阈值 0 时始终不拦
    setIntlCreditsProtectionEnabled(true);
    process.env.CODEBUDDY_INTL_CREDIT_FLOOR = '0';
    try {
        assert.equal(isCredentialBlocked(cred, 'glm-5.3'), false);
        await calibrateForModel({data: cred}, 'glm-5.3');
    } finally {
        process.env.CODEBUDDY_INTL_CREDIT_FLOOR = '5';
    }
});

test('路由集成：关闭积分保护后低余额国际站计费模型放行，重新开启恢复 503', async () => {
    await withServer(
        async (req, res) => {
            if (req.url === '/v2/chat/completions') {
                sse(res);
                return;
            }
            if (req.url === '/v2/billing/meter/get-user-resource') {
                sendJson(res, billingBody(100));
                return;
            }
            sendJson(res, {code: 404}, 404);
        },
        async ({origin, requests}) => {
            const cred = intlCred(origin, 'u-route-switch');
            loadCreds({'intl-switch.json': cred});
            setState({[cred.user_id]: {available: 3, creditsUpdated: Date.now()}});
            setIntlCreditsProtectionEnabled(false);
            try {
                const ok = await postRoute({
                    model: 'glm-5.3',
                    stream: false,
                    messages: [{role: 'user', content: 'hi'}]
                });
                assert.equal(ok.statusCode, 200, ok.body.slice(0, 300));
                assert.match(ok.body, /hello/);
                assert.equal(countBillingRequests(requests), 0, '关闭后请求前不应再校准余额');

                setIntlCreditsProtectionEnabled(true);
                const blocked = await postRoute({
                    model: 'glm-5.3',
                    stream: false,
                    messages: [{role: 'user', content: 'hi'}]
                });
                assert.equal(blocked.statusCode, 503, blocked.body.slice(0, 300));
                assert.match(blocked.body, /积分保护/);
            } finally {
                setIntlCreditsProtectionEnabled(true);
            }
        }
    );
});

test('路由集成：国内站余额为 0 不受积分保护影响', async () => {
    await withServer(
        async (req, res) => {
            if (req.url === '/v2/chat/completions') {
                sse(res);
                return;
            }
            sendJson(res, {code: 404}, 404);
        },
        async ({origin}) => {
            const cred = cnCred(origin, 'u-route-cn');
            loadCreds({'cn-zero.json': cred});
            setState({[cred.user_id]: {available: 0, creditsUpdated: Date.now()}});

            const result = await postRoute({
                model: 'glm-5.3',
                stream: false,
                messages: [{role: 'user', content: 'hi'}]
            });
            assert.equal(result.statusCode, 200, result.body.slice(0, 300));
            assert.match(result.body, /hello/);
        }
    );
});
