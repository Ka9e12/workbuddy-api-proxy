/**
 * 使用侧风控防护与版本可配置化的单元测试
 *
 * 覆盖：
 * - request-pacing：同账号串行间隔、不同账号互不阻塞、大请求额外间隔、配置读取与回退
 * - config：CLI 版本运行时解析（env 覆盖 / 本地包 / 兜底）、codebuddyHeaders 跟随运行时版本
 * - billing-intl：国际站 WorkBuddy 版本可配置，不与国内 CLI 混用
 * - account-proxy：出口隔离审计 auditEgressIsolation
 */
import test from 'node:test';
import assert from 'node:assert/strict';

function withEnv(vars, fn) {
    const backup = {};
    for (const [k, v] of Object.entries(vars)) {
        backup[k] = process.env[k];
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
    }
    try {
        return fn();
    } finally {
        for (const [k, v] of Object.entries(backup)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
    }
}

async function withEnvAsync(vars, fn) {
    const backup = {};
    for (const [k, v] of Object.entries(vars)) {
        backup[k] = process.env[k];
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
    }
    try {
        return await fn();
    } finally {
        for (const [k, v] of Object.entries(backup)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
    }
}

const {RequestPacer, resolvePacingConfig, pacingKeyForCredential, DEFAULT_MIN_REQUEST_INTERVAL_MS, DEFAULT_LARGE_REQUEST_BYTES, DEFAULT_LARGE_REQUEST_DELAY_MS} = await import('../src/services/codebuddy/request-pacing.js');
const {resolveCliVersion, resolveOpenAiSdkVersion, codebuddyHeaders} = await import('../src/services/codebuddy/config.js');
const intl = await import('../src/services/codebuddy/billing-intl.js');
const {auditEgressIsolation, proxyMapKeysForCredential, describeProxyForLog, resolveProxyForCredential} = await import('../src/services/codebuddy/account-proxy.js');

test('resolvePacingConfig 默认值温和且为数值', () => {
    withEnv({CODEBUDDY_MIN_REQUEST_INTERVAL_MS: undefined, CODEBUDDY_LARGE_REQUEST_BYTES: undefined, CODEBUDDY_LARGE_REQUEST_DELAY_MS: undefined}, () => {
        const cfg = resolvePacingConfig();
        assert.equal(cfg.minIntervalMs, DEFAULT_MIN_REQUEST_INTERVAL_MS);
        assert.equal(cfg.largeRequestBytes, DEFAULT_LARGE_REQUEST_BYTES);
        assert.equal(cfg.largeRequestDelayMs, DEFAULT_LARGE_REQUEST_DELAY_MS);
    });
});

test('resolvePacingConfig 支持环境变量覆盖，非法值回退默认', () => {
    withEnv({CODEBUDDY_MIN_REQUEST_INTERVAL_MS: '120', CODEBUDDY_LARGE_REQUEST_BYTES: '4096', CODEBUDDY_LARGE_REQUEST_DELAY_MS: '300'}, () => {
        const cfg = resolvePacingConfig();
        assert.equal(cfg.minIntervalMs, 120);
        assert.equal(cfg.largeRequestBytes, 4096);
        assert.equal(cfg.largeRequestDelayMs, 300);
    });
    withEnv({CODEBUDDY_MIN_REQUEST_INTERVAL_MS: 'abc'}, () => {
        assert.equal(resolvePacingConfig().minIntervalMs, DEFAULT_MIN_REQUEST_INTERVAL_MS);
    });
});

test('RequestPacer 同一账号连续两次请求间隔不小于配置值', async () => {
    await withEnvAsync({CODEBUDDY_MIN_REQUEST_INTERVAL_MS: '120', CODEBUDDY_LARGE_REQUEST_BYTES: '999999', CODEBUDDY_LARGE_REQUEST_DELAY_MS: '0'}, async () => {
        const pacer = new RequestPacer();
        const first = await pacer.acquire('u-1', {bytes: 10});
        const second = await pacer.acquire('u-1', {bytes: 10});
        assert.equal(first.waitedMs, 0, '首次请求不应等待');
        assert.ok(second.waitedMs >= 100, `第二次请求应等待约 120ms，实际 ${second.waitedMs}`);
        assert.ok(second.sentAt - first.sentAt >= 110, '两次实际发出时间应有间隔');
    });
});

test('RequestPacer 不同账号之间互不阻塞', async () => {
    await withEnvAsync({CODEBUDDY_MIN_REQUEST_INTERVAL_MS: '200', CODEBUDDY_LARGE_REQUEST_BYTES: '999999', CODEBUDDY_LARGE_REQUEST_DELAY_MS: '0'}, async () => {
        const pacer = new RequestPacer();
        await pacer.acquire('u-a', {bytes: 10});
        const t0 = Date.now();
        const other = await pacer.acquire('u-b', {bytes: 10});
        const elapsed = Date.now() - t0;
        assert.equal(other.waitedMs, 0);
        assert.ok(elapsed < 100, `不同账号不应等待，实际 ${elapsed}ms`);
    });
});

test('RequestPacer 大请求（超过阈值）触发额外间隔', async () => {
    await withEnvAsync({CODEBUDDY_MIN_REQUEST_INTERVAL_MS: '10', CODEBUDDY_LARGE_REQUEST_BYTES: '1000', CODEBUDDY_LARGE_REQUEST_DELAY_MS: '150'}, async () => {
        const pacer = new RequestPacer();
        await pacer.acquire('u-big', {bytes: 10});
        const large = await pacer.acquire('u-big', {bytes: 5000});
        assert.equal(large.large, true);
        assert.ok(large.waitedMs >= 120, `大请求应等待约 150ms，实际 ${large.waitedMs}`);
        assert.equal(pacer.getStats('u-big').largeRequests, 1);
        assert.equal(pacer.getStats('u-big').requests, 2);
    });
});

test('RequestPacer 上一次是大请求时，紧接着的小请求也拉开间隔', async () => {
    await withEnvAsync({CODEBUDDY_MIN_REQUEST_INTERVAL_MS: '10', CODEBUDDY_LARGE_REQUEST_BYTES: '1000', CODEBUDDY_LARGE_REQUEST_DELAY_MS: '150'}, async () => {
        const pacer = new RequestPacer();
        await pacer.acquire('u-x', {bytes: 5000});
        const small = await pacer.acquire('u-x', {bytes: 10});
        assert.equal(small.large, false);
        assert.ok(small.waitedMs >= 120, `大请求后的小请求也应等待约 150ms，实际 ${small.waitedMs}`);
    });
});

test('pacingKeyForCredential 按账号隔离，匿名对象各自独立', () => {
    assert.equal(pacingKeyForCredential({user_id: 'u1'}), 'u1');
    assert.equal(pacingKeyForCredential({user_info: {email: 'a@b.com'}}), 'a@b.com');
    const a = {bearer_token: 't'};
    const b = {bearer_token: 't'};
    const ka = pacingKeyForCredential(a);
    assert.equal(pacingKeyForCredential(a), ka, '同一对象应稳定');
    assert.notEqual(pacingKeyForCredential(b), ka, '不同匿名对象不应共用节流键');
});

test('resolveCliVersion 支持环境变量覆盖，且优先于本地包', () => {
    withEnv({CODEBUDDY_CLI_VERSION: '9.9.9'}, () => {
        assert.equal(resolveCliVersion(), '9.9.9');
    });
    withEnv({CODEBUDDY_CLI_VERSION: undefined}, () => {
        const v = resolveCliVersion();
        assert.match(v, /^\d+\.\d+\.\d+/);
    });
});

test('resolveOpenAiSdkVersion 支持环境变量覆盖', () => {
    withEnv({CODEBUDDY_OPENAI_SDK_VERSION: '7.0.0'}, () => {
        assert.equal(resolveOpenAiSdkVersion(), '7.0.0');
    });
    withEnv({CODEBUDDY_OPENAI_SDK_VERSION: undefined}, () => {
        assert.match(resolveOpenAiSdkVersion(), /^\d+\.\d+\.\d+/);
    });
});

test('codebuddyHeaders 的 UA 与 X-IDE-Version 跟随运行时环境变量', () => {
    withEnv({CODEBUDDY_CLI_VERSION: '2.192.0'}, () => {
        const h = codebuddyHeaders('tok', {userId: 'u-1', baseUrl: 'https://www.codebuddy.cn'});
        assert.equal(h['X-IDE-Version'], '2.192.0');
        assert.equal(h['User-Agent'], 'CLI/2.192.0 CodeBuddy/2.192.0');
    });
    withEnv({CODEBUDDY_CLI_VERSION: '2.200.0'}, () => {
        const h = codebuddyHeaders('tok', {userId: 'u-1', baseUrl: 'https://www.codebuddy.cn'});
        assert.equal(h['X-IDE-Version'], '2.200.0');
    });
});

test('intlApiHeaders 默认使用国际站官方客户端形状（WorkBuddy 5.8.3 单段 UA）', () => {
    withEnv({CODEBUDDY_INTL_CLIENT_VERSION: undefined, CODEBUDDY_INTL_CLI_VERSION: undefined}, () => {
        const h = intl.intlApiHeaders({bearer_token: 't', user_id: 'u-1'});
        assert.equal(h['X-IDE-Version'], '5.8.3');
        // 对齐官方 WorkBuddy 客户端（byteat/workbuddy-global-checkin core.js）：
        // UA 只有单段 WorkBuddy/<appVersion>，不再是三段式 WorkBuddy/... CLI/...
        assert.equal(h['User-Agent'], 'WorkBuddy/5.8.3');
        assert.equal(h['X-IDE-Type'], 'WorkBuddy');
        assert.equal(h['X-IDE-Name'], 'WorkBuddy');
        assert.equal(h['X-Product'], 'WorkBuddy');
        assert.equal(h['X-Requested-With'], 'XMLHttpRequest');
        assert.equal(h['X-CodeBuddy-Request'], '1');
        assert.equal(h['X-Agent-Purpose'], 'conversation');
        assert.equal(h['Accept-Language'], 'en-US');
        // 不伪造设备令牌/会话 ID（官方客户端也不带这些）
        assert.equal(h['X-Device-Token'], undefined);
        assert.equal(h['X-Machine-ID'], undefined);
        assert.equal(h['X-Session-ID'], undefined);
    });
});

test('intlApiHeaders 支持环境变量与凭证字段覆盖版本，且与国内 CLI 版本隔离', () => {
    withEnv({CODEBUDDY_INTL_CLIENT_VERSION: '6.0.0', CODEBUDDY_INTL_CLI_VERSION: '3.0.0', CODEBUDDY_CLI_VERSION: '9.9.9'}, () => {
        const h = intl.intlApiHeaders({bearer_token: 't', user_id: 'u-1'});
        assert.equal(h['X-IDE-Version'], '6.0.0');
        assert.equal(h['User-Agent'], 'WorkBuddy/6.0.0');
        // 国内 CLI 版本变量不应影响国际站身份
        assert.ok(!h['User-Agent'].includes('9.9.9'));
        // 凭证字段优先级最高
        const h2 = intl.intlApiHeaders({bearer_token: 't', user_id: 'u-1', intl_client_version: '6.1.0', intl_cli_version: '3.1.0'});
        assert.equal(h2['X-IDE-Version'], '6.1.0');
        assert.equal(h2['User-Agent'], 'WorkBuddy/6.1.0');
    });
});

test('auditEgressIsolation 识别共用出口与独立出口', () => {
    withEnv({CODEBUDDY_ACCOUNT_PROXIES: JSON.stringify({u1: 'http://user:pass@10.0.0.1:8080', u2: 'socks5://10.0.0.2:1080'}), HTTPS_PROXY: undefined, HTTP_PROXY: undefined}, () => {
        const audit = auditEgressIsolation([
            {user_id: 'u1'},          // 独立代理 10.0.0.1
            {user_id: 'u2'},          // 独立代理 10.0.0.2
            {user_id: 'u3'},          // 未绑定 → global
            {user_id: 'u4'},          // 未绑定 → global
            {user_id: 'u5', proxy_url: 'direct'}, // 强制直连
        ]);
        assert.equal(audit.total, 5);
        assert.equal(audit.isolated, 3, 'u1、u2、u5 各自独立');
        assert.equal(audit.sharedGroups.length, 1);
        assert.equal(audit.sharedGroups[0].egress, 'global');
        assert.deepEqual(audit.sharedGroups[0].accounts.sort(), ['u3', 'u4']);
        // 脱敏：代理密码不出现在分组描述中
        const allEgress = Object.keys(audit.groups).join(',');
        assert.ok(!allEgress.includes('pass'), '出口描述不应泄露代理密码');
    });
});

test('proxyMapKeysForCredential 列出 user_id / 文件名 / email 匹配键', () => {
    const keys = proxyMapKeysForCredential({user_id: 'u1', __filename: 'c0.json', user_info: {email: 'e@x.com'}});
    assert.deepEqual(keys, ['u1', 'c0.json', 'e@x.com']);
});

test('describeProxyForLog 与 resolveProxyForCredential 行为保持一致', () => {
    withEnv({CODEBUDDY_ACCOUNT_PROXIES: JSON.stringify({'c9.json': 'http://127.0.0.1:7897'}), HTTPS_PROXY: undefined, HTTP_PROXY: undefined}, () => {
        const cred = {__filename: 'c9.json'};
        assert.equal(resolveProxyForCredential(cred), 'http://127.0.0.1:7897');
        assert.equal(describeProxyForLog(resolveProxyForCredential(cred)), 'http://127.0.0.1:7897/');
        assert.equal(describeProxyForLog(undefined), 'global');
        assert.equal(describeProxyForLog(null), 'direct');
    });
});
