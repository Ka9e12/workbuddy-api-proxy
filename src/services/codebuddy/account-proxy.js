/**
 * 按账号解析出站代理
 *
 * 背景（社区调研，2026-12）：
 * - workbuddy2api-panel #383：共用同一出口 IP 的 global 号被 11140 连坐，独立 SOCKS5 出口的号 0 封；
 *   维护者结论：出口（IP/ASN）连坐是第一嫌疑，每号独立出口最有效。
 * - 本项目原本所有上游请求共用 HTTPS_PROXY / HTTP_PROXY，或全部直连，账号之间没有出口隔离。
 *
 * 解析优先级：
 *   1. 凭证自带 proxy_url / proxyUrl 字段（可写 "direct" 强制直连）
 *   2. 环境变量 CODEBUDDY_ACCOUNT_PROXIES（JSON 对象，key 可以是 user_id / 文件名 / email）
 *   3. 未配置 → 返回 undefined，交给 http-client 回退到全局 HTTPS_PROXY / HTTP_PROXY；
 *      若全局也没配则直连（所有未绑定账号共用本机出口，会被上游视为同一出口）
 *
 * 不在这里校验代理是否可达；非法 URL 由 http-client 的 getProxyAgent 报错。
 * @module services/codebuddy/account-proxy
 */

import logger from '../../utils/logger.js';

const DIRECT_SENTINELS = new Set(['direct', 'none', 'off', 'false', '0']);

/**
 * 规范化代理值：空串/占位符视为未配置；"direct" 等哨兵值表示强制直连（返回 null）
 * @param {*} raw
 * @returns {string|null|undefined} undefined=未配置，null=强制直连，string=代理 URL
 */
export function normalizeProxyValue(raw) {
    if (raw === undefined || raw === null) return undefined;
    if (typeof raw !== 'string') return undefined;
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    if (DIRECT_SENTINELS.has(trimmed.toLowerCase())) return null;
    return trimmed;
}

/**
 * 读取并解析 CODEBUDDY_ACCOUNT_PROXIES（每次调用都读，便于测试与热改）
 * 非法 JSON 只告警一次，不抛出，避免一个配置笔误阻断全部请求。
 * @returns {Record<string, string>}
 */
let warnedInvalidMap = false;
export function parseAccountProxyMap() {
    const raw = process.env.CODEBUDDY_ACCOUNT_PROXIES;
    if (!raw || !raw.trim()) return {};
    try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            if (!warnedInvalidMap) {
                logger.warn('[CodeBuddy] CODEBUDDY_ACCOUNT_PROXIES 必须是 JSON 对象（key → 代理 URL），已忽略');
                warnedInvalidMap = true;
            }
            return {};
        }
        return parsed;
    } catch (err) {
        if (!warnedInvalidMap) {
            logger.warn(`[CodeBuddy] CODEBUDDY_ACCOUNT_PROXIES 不是合法 JSON，已忽略: ${err.message}`);
            warnedInvalidMap = true;
        }
        return {};
    }
}

/**
 * 列出可用于在 CODEBUDDY_ACCOUNT_PROXIES 中匹配该凭证的 key
 * @param {Object} credential
 * @returns {string[]}
 */
export function proxyMapKeysForCredential(credential) {
    const keys = [];
    if (!credential || typeof credential !== 'object') return keys;
    if (credential.user_id) keys.push(String(credential.user_id));
    const filename = credential.__filename || credential._filename || credential.filename;
    if (filename) keys.push(String(filename));
    if (credential.user_info?.email) keys.push(String(credential.user_info.email));
    if (credential.email) keys.push(String(credential.email));
    return keys;
}

/**
 * 解析某个凭证应该走哪个出口代理
 * @param {Object} credential - 凭证数据对象
 * @returns {string|null|undefined} undefined=未配置（走全局代理/直连），null=强制直连，string=代理 URL
 */
export function resolveProxyForCredential(credential) {
    if (!credential || typeof credential !== 'object') return undefined;

    // 1) 凭证自带字段优先（显式配置优先级最高）
    const own = normalizeProxyValue(credential.proxy_url ?? credential.proxyUrl);
    if (own !== undefined) return own;

    // 2) 环境变量映射：按 user_id / 文件名 / email 依次匹配
    const map = parseAccountProxyMap();
    const keys = proxyMapKeysForCredential(credential);

    for (const key of keys) {
        if (Object.prototype.hasOwnProperty.call(map, key)) {
            const resolved = normalizeProxyValue(map[key]);
            if (resolved !== undefined) return resolved;
        }
    }
    return undefined;
}

/**
 * 日志/面板用的脱敏代理描述（隐藏账号密码）
 * @param {string|null|undefined} proxyUrl
 * @returns {string}
 */
export function describeProxyForLog(proxyUrl) {
    if (proxyUrl === null) return 'direct';
    if (proxyUrl === undefined) return 'global';
    try {
        const parsed = new URL(proxyUrl);
        if (parsed.username || parsed.password) {
            parsed.username = '***';
            parsed.password = '***';
        }
        return parsed.toString();
    } catch {
        return 'invalid';
    }
}

/**
 * 出口隔离审计：按脱敏后的出口把账号分组，找出共用同一出口的账号。
 *
 * 上游（11140）会按出口 IP/ASN 连坐，多个账号共用一个出口时，一个被封可能拖累整组。
 * 这里只做诊断，不阻断请求；返回值可直接给面板或启动日志。
 * @param {Array<Object>} credentials - 凭证数据对象数组
 * @returns {{total:number, isolated:number, sharedGroups:Array<{egress:string, accounts:string[]}>, groups:Object<string,string[]>}}
 */
export function auditEgressIsolation(credentials) {
    const groups = {};
    const list = Array.isArray(credentials) ? credentials : [];
    for (const cred of list) {
        if (!cred || typeof cred !== 'object') continue;
        const account = String(cred.user_id || cred.user_info?.email || cred.email || 'unknown');
        const egress = describeProxyForLog(resolveProxyForCredential(cred));
        if (!groups[egress]) groups[egress] = [];
        if (!groups[egress].includes(account)) groups[egress].push(account);
    }
    const sharedGroups = Object.entries(groups)
        .filter(([, accounts]) => accounts.length > 1)
        .map(([egress, accounts]) => ({egress, accounts}));
    let isolated = 0;
    for (const accounts of Object.values(groups)) {
        if (accounts.length === 1) isolated += 1;
    }
    return {total: list.length, isolated, sharedGroups, groups};
}
