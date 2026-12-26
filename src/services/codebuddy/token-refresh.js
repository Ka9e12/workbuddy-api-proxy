/**
 * 会话存活性求证：用 refresh token 向刷新端点求证
 *
 * 为什么需要：网关 401 的响应体是 APISIX/openresty 的 HTML 页，
 * 「token 真失效」与「瞬时拦截」看起来一模一样。单看 401 就计死号，
 * 会把风控/边缘抖动误杀成掉登录。refresh 端点的结果才是判据：
 *   - 刷新成功           → alive（会话仍有效，401 只是那次被拦）
 *   - 4xx 业务信封明确拒绝 → dead（token 真失效）
 *   - 其它（网络/5xx/429/网关401/403 无信封）→ inconclusive
 *
 * 刷新成功会轮换 refresh token：调用方必须把新 token 落盘，
 * 否则重启后旧 RT 失效就真的掉登录了。
 * @module services/codebuddy/token-refresh
 */

import {randomUUID} from 'crypto';
import {request, readBody, isNetworkError} from '../../utils/http-client.js';
import {getCodebuddyBaseUrl, resolveCliVersion} from './config.js';
import {resolveProxyForCredential} from './account-proxy.js';
import logger from '../../utils/logger.js';

export const REFRESH_VERDICT = {
    ALIVE: 'alive',
    DEAD: 'dead',
    INCONCLUSIVE: 'inconclusive'
};

/** 同一 refresh token 的并发请求只发一次刷新（单飞） */
const inFlight = new Map();

/**
 * 判断响应体是否为上游业务信封（含 code 或 msg 字段的 JSON）
 * 网关拦截返回的是 HTML/纯文本，没有业务信封
 * @param {string} text
 * @returns {boolean}
 */
export function hasBusinessEnvelope(text) {
    if (!text) return false;
    try {
        const parsed = JSON.parse(text);
        if (!parsed || typeof parsed !== 'object') return false;
        return ('code' in parsed) || ('msg' in parsed);
    } catch {
        return false;
    }
}

function buildRefreshHeaders(credential, baseUrl) {
    const host = new URL(baseUrl).host;
    const headers = {
        Accept: 'application/json, text/plain, */*',
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
        Origin: baseUrl,
        Referer: `${baseUrl}/`,
        'User-Agent': `CLI/${resolveCliVersion()} CodeBuddy/${resolveCliVersion()}`,
        // 安全红线：refresh token 只允许出现在刷新端点，绝不能进 chat 请求
        'X-Refresh-Token': credential.refresh_token,
        'X-Auth-Refresh-Source': 'plugin',
        'X-Product': 'SaaS',
        'X-Request-ID': randomUUID()
    };
    if (credential.user_id) headers['X-User-Id'] = credential.user_id;
    if (credential.enterprise_id) headers['X-Enterprise-Id'] = credential.enterprise_id;
    headers['X-Domain'] = credential.domain || host;
    // 真机 refresh 同时带旧 access token 与 refresh token；两者都缺失时才显式声明无 Authorization。
    // 只发 RT 也能过，但少了旧 AT 的这一跳与真机形态不一致，容易被网关按客户端指纹差异区别对待。
    if (credential.bearer_token) {
        headers.Authorization = `Bearer ${credential.bearer_token}`;
    } else {
        headers['X-No-Authorization'] = 'true';
    }
    return headers;
}

/**
 * 解析刷新响应
 * @param {number} status
 * @param {string} text
 * @returns {{verdict: string, tokens?: object, reason: string, code?: number|string|null}}
 */
export function classifyRefreshResponse(status, text) {
    const envelope = hasBusinessEnvelope(text);

    // 上游抖动/限流/网关拦截：都不是「token 失效」的证据
    if (status >= 500 || status === 429) {
        return {verdict: REFRESH_VERDICT.INCONCLUSIVE, reason: `http-${status}`, code: null};
    }
    if (status === 401 && !envelope) {
        return {verdict: REFRESH_VERDICT.INCONCLUSIVE, reason: 'gateway-401', code: null};
    }
    if (status === 403 && !envelope) {
        return {verdict: REFRESH_VERDICT.INCONCLUSIVE, reason: 'waf-blocked', code: null};
    }

    let parsed = null;
    try {
        parsed = JSON.parse(text);
    } catch {
        // 非 JSON：4xx 无信封按参考实现归为 dead；2xx 无有效信封无法确认
        if (status >= 400 && status < 500) {
            return {verdict: REFRESH_VERDICT.DEAD, reason: `http-${status}`, code: null};
        }
        return {verdict: REFRESH_VERDICT.INCONCLUSIVE, reason: 'non-json-response', code: null};
    }

    const code = parsed?.code ?? parsed?.data?.code ?? null;
    const data = parsed?.data && typeof parsed.data === 'object' ? parsed.data : {};
    const accessToken = typeof data.accessToken === 'string' ? data.accessToken : '';

    if (parsed?.code === 0 && accessToken) {
        const tokens = {accessToken};
        if (typeof data.refreshToken === 'string' && data.refreshToken) tokens.refreshToken = data.refreshToken;
        if (typeof data.expiresIn === 'number' && data.expiresIn > 0) tokens.expiresIn = data.expiresIn;
        if (typeof data.refreshExpiresIn === 'number' && data.refreshExpiresIn > 0) tokens.refreshExpiresIn = data.refreshExpiresIn;
        if (typeof data.domain === 'string' && data.domain) tokens.domain = data.domain;
        return {verdict: REFRESH_VERDICT.ALIVE, tokens, reason: 'refreshed', code: 0};
    }

    // 应用层明确拒绝（含 2xx 但 code 非 0 / 缺 accessToken），或 4xx 业务信封
    return {verdict: REFRESH_VERDICT.DEAD, reason: parsed?.code === 0 ? 'missing-access-token' : 'business-rejected', code};
}

async function doVerify(credential) {
    if (!credential?.refresh_token) {
        return {verdict: REFRESH_VERDICT.INCONCLUSIVE, reason: 'missing-refresh-token'};
    }
    const baseUrl = getCodebuddyBaseUrl(credential.base_url);
    const url = `${baseUrl}/v2/plugin/auth/token/refresh`;
    let response;
    try {
        response = await request(url, {
            method: 'POST',
            headers: buildRefreshHeaders(credential, baseUrl),
            body: '{}',
            timeout: 15000,
            // 刷新求证必须走该账号自己的出口，否则换出口会让上游看到同一 refresh token 来自两个 IP
            proxyUrl: resolveProxyForCredential(credential)
        });
    } catch (error) {
        if (isNetworkError(error)) {
            logger.warn(`[CodeBuddy] 刷新求证网络失败（不判死）: ${error.message}`);
            return {verdict: REFRESH_VERDICT.INCONCLUSIVE, reason: 'network-error'};
        }
        return {verdict: REFRESH_VERDICT.INCONCLUSIVE, reason: 'request-error'};
    }

    let text = '';
    try {
        text = await readBody(response.body);
    } catch (error) {
        logger.warn(`[CodeBuddy] 读取刷新响应失败（不判死）: ${error.message}`);
        return {verdict: REFRESH_VERDICT.INCONCLUSIVE, reason: 'body-read-error'};
    }

    const result = classifyRefreshResponse(response.status, text);
    if (result.verdict === REFRESH_VERDICT.ALIVE) {
        logger.info(`[CodeBuddy] 刷新求证成功，token 已轮换`);
    } else {
        logger.warn(
            `[CodeBuddy] 刷新求证结论: ${result.verdict} (status=${response.status}, reason=${result.reason})`
        );
    }
    return {...result, status: response.status};
}

/**
 * 用 refresh token 求证会话是否仍有效（单飞：同 refresh token 并发只刷新一次）
 * @param {Object} credential - 凭证数据对象
 * @returns {Promise<{verdict: string, tokens?: {accessToken: string, refreshToken?: string, expiresIn?: number, refreshExpiresIn?: number, domain?: string}, reason?: string, status?: number, code?: number|string|null}>}
 */
export function verifySessionByRefresh(credential) {
    const key = credential?.refresh_token;
    if (!key) {
        return Promise.resolve({verdict: REFRESH_VERDICT.INCONCLUSIVE, reason: 'missing-refresh-token'});
    }
    if (inFlight.has(key)) return inFlight.get(key);
    const promise = doVerify(credential).finally(() => {
        inFlight.delete(key);
    });
    inFlight.set(key, promise);
    return promise;
}

/**
 * 401 后的完整刷新流程：求证会话 + 成功时把轮换的新 token 写回凭证存储。
 *
 * 写回必须落盘：刷新成功会轮换 refresh token，若只改内存，重启后旧 RT 失效就会真的掉登录。
 * credential-store 用动态 import：其单例在模块求值时会初始化凭证目录，测试需要在
 * import 之前设好 CODEBUDDY_CREDS_DIR，顶层静态导入会把初始化提前到不可控时机。
 * @param {Object} credential
 * @returns {Promise<{verdict: string, tokens?: object, reason?: string}>}
 */
export async function refreshCredentialSession(credential) {
    const result = await verifySessionByRefresh(credential);
    if (result.verdict !== REFRESH_VERDICT.ALIVE || !result.tokens?.accessToken) {
        return result;
    }
    try {
        const {credentialStore} = await import('./credential-store.js');
        const tm = credentialStore.getTokenManager();
        const index = tm.indexOfCredential(credential);
        if (index >= 0) {
            tm.applyRefreshedTokens(index, result.tokens);
        } else {
            logger.warn('[CodeBuddy] 刷新成功但凭证已不在池中，无法写回新 token');
        }
    } catch (error) {
        logger.error(`[CodeBuddy] 刷新 token 写回失败: ${error.message}`);
    }
    return result;
}
