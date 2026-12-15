import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdir, rm, writeFile, readFile, readdir, unlink} from 'node:fs/promises';
import {join} from 'node:path';

/**
 * 2A：401 刷新求证与归因
 *
 * 验证链路：
 *   上游 chat 返回 401 → 调 /v2/plugin/auth/token/refresh 求证
 *     alive  → 携带新 token 原地重放，成功；新 token 落盘
 *     dead   → 不重放，account 会话失效计数累加；连续 3 次禁用
 *     inconclusive → 不罚号，换号重试（网关抖动不该误杀健康号）
 */

const CREDS_DIR = '.tmp-refresh-creds';
process.env.CODEBUDDY_CREDS_DIR = CREDS_DIR;
process.env.CODEBUDDY_CONNECT_TIMEOUT_MS = '3000';
process.env.CODEBUDDY_IDLE_TIMEOUT_MS = '3000';
process.env.CODEBUDDY_FAILOVER_ATTEMPTS = '2';

await mkdir(join(CREDS_DIR, 'credentials'), {recursive: true});
const {routeCodebuddyRequest} = await import('../src/routes/codebuddy.js');
const {credentialStore} = await import('../src/services/codebuddy/credential-store.js');
const {classifyRefreshResponse, REFRESH_VERDICT} = await import('../src/services/codebuddy/token-refresh.js');

const credDir = join(CREDS_DIR, 'credentials');

async function resetAccounts(accounts) {
    for (const file of await readdir(credDir)) {
        await rm(join(credDir, file), {force: true});
    }
    const now = Math.floor(Date.now() / 1000);
    for (const acc of accounts) {
        await writeFile(
            join(credDir, acc.filename),
            JSON.stringify({
                bearer_token: acc.bearerToken,
                refresh_token: acc.refreshToken,
                user_id: acc.filename,
                base_url: acc.baseUrl,
                created_at: now,
                expires_in: 999999
            })
        );
    }
    const tm = credentialStore.getTokenManager();
    tm.credentials = [];
    tm.disabledIndexes = [];
    tm.sessionAffinity.clear();
    tm.rateLimitedIndexes.clear();
    tm.modelCooldowns.clear();
    tm.failureStreaks.clear();
    tm.softStreaks.clear();
    tm.sessionDeadFails.clear();
    tm.priorityOrder = [];
    tm.manualSelectedIndex = null;
    tm.currentIndex = 0;
    tm.loadAllTokens();
    return tm;
}

function post(path, body) {
    return new Promise((resolve) => {
        const payload = JSON.stringify(body);
        let statusCode = 200;
        let data = '';
        const req = {
            method: 'POST',
            url: path,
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

function startUpstream(handler) {
    const server = createServer(handler);
    return new Promise((resolve) => {
        server.listen(0, '127.0.0.1', () => {
            resolve({server, baseUrl: `http://127.0.0.1:${server.address().port}`});
        });
    });
}

function sseOk(res, model = 'glm-5.3') {
    res.writeHead(200, {'Content-Type': 'text/event-stream'});
    res.write(
        `data: ${JSON.stringify({
            id: 'chatcmpl-test',
            model,
            choices: [{index: 0, delta: {content: 'hello'}, finish_reason: null}]
        })}\n\n`
    );
    res.write(
        `data: ${JSON.stringify({
            id: 'chatcmpl-test',
            model,
            choices: [{index: 0, delta: {}, finish_reason: 'stop'}],
            usage: {prompt_tokens: 1, completion_tokens: 1, total_tokens: 2}
        })}\n\n`
    );
    res.write('data: [DONE]\n\n');
    res.end();
}

test.after(async () => {
    await rm(CREDS_DIR, {recursive: true, force: true});
});

test('classifyRefreshResponse: 4xx 明确业务拒绝判 dead，网关 401/5xx/429 判 inconclusive', () => {
    assert.equal(
        classifyRefreshResponse(401, JSON.stringify({code: 11101, msg: 'invalid token'})).verdict,
        REFRESH_VERDICT.DEAD,
        '带业务信封的 401 是明确拒绝'
    );
    assert.equal(
        classifyRefreshResponse(401, '<html>403 Forbidden</html>').verdict,
        REFRESH_VERDICT.INCONCLUSIVE,
        '无信封的网关 401 只是拦截'
    );
    assert.equal(
        classifyRefreshResponse(429, '{"code":0}').verdict,
        REFRESH_VERDICT.INCONCLUSIVE,
        '429 是限流，不是 token 失效'
    );
    assert.equal(
        classifyRefreshResponse(503, '<html>upstream</html>').verdict,
        REFRESH_VERDICT.INCONCLUSIVE,
        '5xx 是上游抖动，不是 token 失效'
    );
    assert.equal(
        classifyRefreshResponse(200, JSON.stringify({code: 0, data: {accessToken: 'new-at', refreshToken: 'new-rt'}})).verdict,
        REFRESH_VERDICT.ALIVE
    );
});

test('401 后 refresh 成功：携带新 access token 原地重放并成功，新 token 落盘', async () => {
    let chatCalls = 0;
    let refreshCalls = 0;
    let sawNewBearer = false;
    const upstream = await startUpstream((req, res) => {
        if (req.url === '/v2/plugin/auth/token/refresh') {
            refreshCalls++;
            let body = '';
            req.on('data', (c) => (body += c));
            req.on('end', () => {
                assert.equal(req.headers['x-refresh-token'], 'old-rt');
                res.writeHead(200, {'Content-Type': 'application/json'});
                res.end(
                    JSON.stringify({
                        code: 0,
                        data: {accessToken: 'new-at', refreshToken: 'new-rt', expiresIn: 3600}
                    })
                );
            });
            return;
        }
        if (req.url.startsWith('/v3/config')) {
            res.writeHead(200, {'Content-Type': 'application/json'});
            res.end(JSON.stringify({data: {models: [{id: 'glm-5.3', name: 'glm-5.3'}]}}));
            return;
        }
        chatCalls++;
        if (req.headers.authorization === 'Bearer new-at') {
            sawNewBearer = true;
            sseOk(res);
            return;
        }
        res.writeHead(401, {'Content-Type': 'text/html'});
        res.end('<html>401 Unauthorized</html>');
    });

    try {
        await resetAccounts([
            {filename: 'a.json', bearerToken: 'old-at', refreshToken: 'old-rt', baseUrl: upstream.baseUrl}
        ]);
        const result = await post('/codebuddy/v1/chat/completions', {
            model: 'glm-5.3',
            stream: false,
            messages: [{role: 'user', content: 'hi'}]
        });

        assert.equal(result.statusCode, 200, `应刷新后重放成功，实际：${result.body.slice(0, 200)}`);
        assert.equal(refreshCalls, 1, '应调用一次 refresh');
        assert.equal(chatCalls, 2, '应先 401 再重放一次');
        assert.equal(sawNewBearer, true, '重放必须携带刷新得到的新 token');

        const disk = JSON.parse(await readFile(join(credDir, 'a.json'), 'utf8'));
        assert.equal(disk.bearer_token, 'new-at', '新 access token 必须落盘');
        assert.equal(disk.refresh_token, 'new-rt', '轮换的新 refresh token 必须落盘');

        const tm = credentialStore.getTokenManager();
        assert.equal(tm.sessionDeadFails.size, 0, '刷新成功不算会话失效');
    } finally {
        upstream.server.close();
    }
});

test('401 后 refresh 明确拒绝：累计会话失效计数，连续 3 次后禁用', async () => {
    let refreshCalls = 0;
    const upstream = await startUpstream((req, res) => {
        if (req.url === '/v2/plugin/auth/token/refresh') {
            refreshCalls++;
            res.writeHead(401, {'Content-Type': 'application/json'});
            res.end(JSON.stringify({code: 11101, msg: 'refresh token invalid'}));
            return;
        }
        if (req.url.startsWith('/v3/config')) {
            res.writeHead(200, {'Content-Type': 'application/json'});
            res.end(JSON.stringify({data: {models: [{id: 'glm-5.3', name: 'glm-5.3'}]}}));
            return;
        }
        res.writeHead(401, {'Content-Type': 'text/html'});
        res.end('<html>401 Unauthorized</html>');
    });

    try {
        await resetAccounts([
            {filename: 'dead.json', bearerToken: 'old-at', refreshToken: 'old-rt', baseUrl: upstream.baseUrl}
        ]);
        // 三次请求，每次都被 401 → refresh 明确拒绝 → 计一次死
        for (let i = 1; i <= 3; i++) {
            await post('/codebuddy/v1/chat/completions', {
                model: 'glm-5.3',
                stream: false,
                messages: [{role: 'user', content: 'hi'}]
            });
            const tm = credentialStore.getTokenManager();
            assert.equal(tm.sessionDeadFails.get(0), i, `第 ${i} 次应累计到 ${i}`);
        }
        const tm = credentialStore.getTokenManager();
        assert.equal(refreshCalls, 3, '每次 401 都应求证');
        assert.equal(tm.disabledIndexes.includes(0), true, '连续 3 次明确拒绝后应禁用');
    } finally {
        upstream.server.close();
    }
});

test('401 后 refresh 结论不确定（网关 401）：不罚号，换号重试成功', async () => {
    let refreshCalls = 0;
    const unhealthy = await startUpstream((req, res) => {
        if (req.url === '/v2/plugin/auth/token/refresh') {
            refreshCalls++;
            res.writeHead(401, {'Content-Type': 'text/html'});
            res.end('<html>gateway block</html>');
            return;
        }
        res.writeHead(401, {'Content-Type': 'text/html'});
        res.end('<html>401</html>');
    });
    const healthy = await startUpstream((req, res) => {
        if (req.url.startsWith('/v3/config')) {
            res.writeHead(200, {'Content-Type': 'application/json'});
            res.end(JSON.stringify({data: {models: [{id: 'glm-5.3', name: 'glm-5.3'}]}}));
            return;
        }
        sseOk(res);
    });

    try {
        const tm = await resetAccounts([
            {filename: 'flaky.json', bearerToken: 'at-1', refreshToken: 'rt-1', baseUrl: unhealthy.baseUrl},
            {filename: 'good.json', bearerToken: 'at-2', refreshToken: 'rt-2', baseUrl: healthy.baseUrl}
        ]);
        tm.setPriorityOrder(['flaky.json', 'good.json']);

        const result = await post('/codebuddy/v1/chat/completions', {
            model: 'glm-5.3',
            stream: false,
            messages: [{role: 'user', content: 'hi'}]
        });

        assert.equal(result.statusCode, 200, `应换号成功，实际：${result.body.slice(0, 200)}`);
        assert.equal(refreshCalls, 1, '应先求证一次');
        const tmAfter = credentialStore.getTokenManager();
        assert.equal(tmAfter.sessionDeadFails.get(0) || 0, 0, '结论不确定不得计死');
        assert.equal(tmAfter.disabledIndexes.includes(0), false, '结论不确定不得禁用');
    } finally {
        unhealthy.server.close();
        healthy.server.close();
    }
});
