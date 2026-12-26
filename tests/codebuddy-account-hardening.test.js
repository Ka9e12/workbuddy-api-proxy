import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm, mkdir, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {TenantTokenManager} from '../src/services/codebuddy/tenant-token-manager.js';
import {credentialStore} from '../src/services/codebuddy/credential-store.js';
import {noteUpstreamFailure} from '../src/services/codebuddy/auth.js';
import {upstreamErrorStatus, buildGatewayHint, CodeBuddyApiError, isAccountRestrictedCode, isWafBlockCode} from '../src/services/codebuddy/api.js';
import {shouldFailover} from '../src/services/codebuddy/failover.js';
import {codebuddyHeaders} from '../src/services/codebuddy/config.js';
import {deriveDeviceIdentity, deviceIdentityHeaders} from '../src/services/codebuddy/device-identity.js';
import {resolveProxyForCredential, describeProxyForLog} from '../src/services/codebuddy/account-proxy.js';

async function withManager(count, run) {
    const dir = await mkdtemp(join(tmpdir(), 'codebuddy-restrict-'));
    const original = credentialStore.tokenManager;
    try {
        await mkdir(join(dir, 'credentials'), {recursive: true});
        const now = Math.floor(Date.now() / 1000);
        for (let i = 0; i < count; i++) {
            await writeFile(
                join(dir, 'credentials', `c${i}.json`),
                JSON.stringify({bearer_token: `t${i}`, user_id: `u${i}`, created_at: now, expires_in: 999999})
            );
        }
        const tm = new TenantTokenManager(dir);
        credentialStore.tokenManager = tm;
        await run(tm, dir);
    } finally {
        credentialStore.tokenManager = original;
        await rm(dir, {recursive: true, force: true});
    }
}

function makeErr(status, code = null) {
    return new CodeBuddyApiError(status, `HTTP ${status}`, {code, body: null});
}
function apiError(status, code = null) {
    return Object.assign(new Error(`upstream ${status}`), {status, code});
}

test('11140 账号级风控限制要换号（账号级封锁，换号有效）', () => {
    assert.equal(shouldFailover(apiError(403, 11140)), true);
    assert.equal(shouldFailover(apiError(403, '11140')), true);
    assert.equal(shouldFailover(apiError(403, 11140), {otherSiteAvailable: false}), true);
});

test('11140 映射为 403 并给出账号级封锁的 hint', () => {
    const err = makeErr(403, 11140);
    assert.equal(upstreamErrorStatus(err), 403);
    const hint = buildGatewayHint(err, 'x');
    assert.match(hint, /11140/);
    assert.match(hint, /账号级/);
    assert.match(hint, /申诉/);
});

test('11140 与 11128 不会混淆：isAccountRestrictedCode / isWafBlockCode', () => {
    assert.equal(isAccountRestrictedCode(11140), true);
    assert.equal(isAccountRestrictedCode('11140'), true);
    assert.equal(isAccountRestrictedCode(11128), false);
    assert.equal(isAccountRestrictedCode(null), false);
    assert.equal(isWafBlockCode(11140), false);
});

test('11140 硬禁用账号并持久化原因；其余账号仍可用', async () => {
    await withManager(2, (tm) => {
        noteUpstreamFailure(new CodeBuddyApiError(403, 'request illegal', {code: 11140}), 0, 'glm-5.0');
        assert.equal(tm.isAccountRestricted(0), true);
        assert.match(tm.accountRestrictions.get(0).reason, /request illegal/);
        assert.equal(tm.isRateLimited(0), false);
        assert.equal(tm.getNextCredential({}).user_id, 'u1');
        const info = tm.getCredentialsInfo();
        const c0 = info.find((c) => c.index === 0);
        assert.equal(c0.isAccountRestricted, true);
        assert.equal(c0.unroutableReason, 'account-restricted');
        assert.match(c0.accountRestrictedReason, /request illegal/);
    });
});

test('11140 限制跨重启保留（按文件名落盘）', async () => {
    await withManager(2, async (tm, dir) => {
        noteUpstreamFailure(new CodeBuddyApiError(403, '账号存在异常行为', {code: 11140}), 0, 'glm-5.0');
        const reloaded = new TenantTokenManager(dir);
        assert.equal(reloaded.isAccountRestricted(0), true);
        assert.equal(reloaded.isAccountRestricted(1), false);
        assert.match(reloaded.accountRestrictions.get(0).reason, /账号存在异常行为/);
        assert.equal(reloaded.getNextCredential({}).user_id, 'u1');
    });
});

test('resetRateLimit 会解除风控限制（申诉成功后人工重置）', async () => {
    await withManager(2, (tm) => {
        tm.markAccountRestricted(0, 'request illegal');
        const result = tm.resetRateLimit(0);
        assert.equal(result.wasAccountRestricted, true);
        assert.equal(tm.isAccountRestricted(0), false);
        // 解除后账号恢复可路由（当前活跃号仍固定在原顺延结果上，不强制切回）
        const c0 = tm.getCredentialsInfo().find((c) => c.index === 0);
        assert.equal(c0.isAccountRestricted, false);
        assert.equal(c0.unroutableReason, null);
        assert.equal(tm.getNextCredential({excludeIndexes: [1]}).user_id, 'u0');
    });
});

test('删除受限账号后，其余账号的风控限制下标同步平移', async () => {
    await withManager(3, (tm) => {
        tm.markAccountRestricted(1, 'restricted-1');
        tm.markAccountRestricted(2, 'restricted-2');
        tm.deleteCredential(0);
        assert.equal(tm.isAccountRestricted(0), true);
        assert.equal(tm.isAccountRestricted(1), true);
        assert.equal(tm.accountRestrictions.get(0).reason, 'restricted-1');
        assert.equal(tm.accountRestrictions.get(1).reason, 'restricted-2');
    });
});

test('全池都被 11140 限制时 getNextCredential 返回 null（不兜底选受限号）', async () => {
    await withManager(2, (tm) => {
        tm.markAccountRestricted(0, 'a');
        tm.markAccountRestricted(1, 'b');
        assert.equal(tm.getNextCredential({}), null);
    });
});

test('设备身份头默认不发送（CLI 身份），显式开启才注入且按账号隔离', () => {
    const credA = {user_id: 'u-a', bearer_token: 't'};
    const credB = {user_id: 'u-b', bearer_token: 't'};
    const prev = process.env.CODEBUDDY_DEVICE_HEADERS;
    delete process.env.CODEBUDDY_DEVICE_HEADERS;
    try {
        assert.deepEqual(deviceIdentityHeaders(credA), {});
        const idA1 = deriveDeviceIdentity(credA, {secret: 'test-secret'});
        const idA2 = deriveDeviceIdentity(credA, {secret: 'test-secret'});
        const idB = deriveDeviceIdentity(credB, {secret: 'test-secret'});
        assert.equal(idA1.deviceToken, idA2.deviceToken, '同账号重启不漂移');
        assert.equal(idA1.deviceToken.length, 465);
        assert.notEqual(idA1.deviceToken, idB.deviceToken, '不同账号不共用 device token');
        assert.notEqual(idA1.machineId, idB.machineId);
        assert.notEqual(idA1.sessionId, idB.sessionId);
        const headers = deviceIdentityHeaders({...credA, device_headers: true}, {secret: 'test-secret'});
        assert.equal(headers['X-Device-Token'], idA1.deviceToken);
        assert.equal(headers['X-Machine-ID'], idA1.machineId);
        assert.equal(headers['X-Session-ID'], idA1.sessionId);
        const built = codebuddyHeaders('tok', {userId: 'u-a', deviceHeaders: headers});
        assert.equal(built['X-Device-Token'], idA1.deviceToken);
        assert.equal(built['X-IDE-Type'], 'CLI');
        assert.equal(built['X-Device-Token'] === deviceIdentityHeaders({...credB, device_headers: true}, {secret: 'test-secret'})['X-Device-Token'], false);
    } finally {
        if (prev === undefined) delete process.env.CODEBUDDY_DEVICE_HEADERS; else process.env.CODEBUDDY_DEVICE_HEADERS = prev;
    }
});

test('设备身份：凭证显式携带真实设备字段时优先沿用', () => {
    const id = deriveDeviceIdentity({user_id: 'u', device_token: 'real-token', machine_id: 'real-machine'}, {secret: 's'});
    assert.equal(id.deviceToken, 'real-token');
    assert.equal(id.machineId, 'real-machine');
    assert.equal(id.source, 'credential');
});

test('账号出口代理：凭证自带 proxy_url 优先，其次 env 映射（user_id/文件名/email），direct 强制直连', () => {
    const prev = process.env.CODEBUDDY_ACCOUNT_PROXIES;
    try {
        delete process.env.CODEBUDDY_ACCOUNT_PROXIES;
        assert.equal(resolveProxyForCredential({user_id: 'u1'}), undefined);
        assert.equal(resolveProxyForCredential({user_id: 'u1', proxy_url: 'socks5://127.0.0.1:1080'}), 'socks5://127.0.0.1:1080');
        assert.equal(resolveProxyForCredential({user_id: 'u1', proxy_url: 'direct'}), null);
        process.env.CODEBUDDY_ACCOUNT_PROXIES = JSON.stringify({'u1': 'socks5://127.0.0.1:1081', 'a.json': 'http://127.0.0.1:8080', 'x@y.com': 'socks5://127.0.0.1:1082'});
        assert.equal(resolveProxyForCredential({user_id: 'u1'}), 'socks5://127.0.0.1:1081');
        assert.equal(resolveProxyForCredential({__filename: 'a.json'}), 'http://127.0.0.1:8080');
        assert.equal(resolveProxyForCredential({user_info: {email: 'x@y.com'}}), 'socks5://127.0.0.1:1082');
        assert.equal(resolveProxyForCredential({user_id: 'nobody'}), undefined);
        assert.equal(describeProxyForLog('http://user:pass@127.0.0.1:8080'), 'http://***:***@127.0.0.1:8080/');
        assert.equal(describeProxyForLog(null), 'direct');
        assert.equal(describeProxyForLog(undefined), 'global');
    } finally {
        if (prev === undefined) delete process.env.CODEBUDDY_ACCOUNT_PROXIES; else process.env.CODEBUDDY_ACCOUNT_PROXIES = prev;
    }
});
