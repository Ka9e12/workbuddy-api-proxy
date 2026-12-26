/**
 * 同请求内换号（failover）的判定
 *
 * 为什么需要：网关原本是「选一个号 → 打一次上游 → 失败就把错误返回给客户端」，
 * 换号只发生在客户端下一次请求时。而客户端拿到 502 后的重试间隔是 0.5s / 1s 级别，
 * 但每次尝试都要重新等一遍上游超时（首字节默认 120s），于是用户感知到的是
 * 「卡好几分钟，中间没有任何提示」。给它一次同请求内的换号机会，能把这段
 * 等待压缩成「一次超时 + 一次成功」。
 *
 * 安全边界：调用方只在 `writeHead(200)` 之前换号，此时客户端一个字节都没收到，
 * 换号对客户端完全透明。一旦开流就不能换，否则会把两条流拼在一起。
 *
 * 纯函数、无 IO，便于离线单测。
 * @module services/codebuddy/failover
 */

import {isNetworkError} from '../../utils/http-client.js';
import {isUpstreamBusyCode, isWafBlockCode, isAccountRestrictedCode} from './api.js';

/** 默认最多尝试几次（含首次）。2 = 首次失败后给一次换号机会 */
export const DEFAULT_MAX_ATTEMPTS = 2;

/** 两次换号尝试之间的最短间隔（毫秒），避免连续撞上游限流/风控 */
export const DEFAULT_FAILOVER_DELAY_MS = 2000;

/**
 * 解析换号间隔；非法配置回退默认值。
 * @param {number} [configured]
 * @returns {number}
 */
export function resolveFailoverDelay(configured) {
    if (Number.isFinite(configured) && configured >= 0) return Math.floor(configured);
    return DEFAULT_FAILOVER_DELAY_MS;
}

/**
 * 该错误是否值得换一个账号重试
 *
 * 判断依据是「换个账号有没有可能成功」：
 * - 网络/超时：可能是这个上游的问题，换站点有意义
 * - 5xx：同上
 * - 429 / 402 / 404：账号级状态，换号直接有效
 * - 6021（集群排队）/ 11128（WAF 拦截）：同站点换号没用，但**跨站点**有用
 *   —— 国际站的 WAF 拦不到国内站。调用方应配合 preferDifferentSite 使用。
 *
 * 值得换的还有：
 * - 6004（今日额度用完）/ 11102（模型权限或不存在）：额度/权限按账号计，
 *   同一个模型换个号可能还有额度或有权限；全部号都失败后再走模型降级链
 *
 * 不值得换的：
 * - 400 请求体不合法：换谁都是同一个错
 * - 11128（WAF）且池子里没有其它站点可换：同站点换号没用，换到别的站点才有效
 *
 * @param {Error} error
 * @param {Object} [context]
 * @param {boolean} [context.otherSiteAvailable] - 是否存在其它站点的可用账号
 * @returns {boolean}
 */
export function shouldFailover(error, context = {}) {
    if (!error) return false;

    // 网络/链路层错误：http-client 抛出的 UpstreamNetworkError 全系列
    if (isNetworkError(error)) return true;

    const status = Number(error.status);
    const code = error.code;

    // 模型级额度/权限：按账号计，换号可能有效（换完再降级模型）
    if (code === 6004 || code === '6004' || code === 11102 || code === '11102') return true;

    // 渠道级排队：同站点换号无效，但调用方会优先挑别的站点
    if (isUpstreamBusyCode(code)) return true;

    // WAF 拦截：只有池子里存在其它站点的可用号时才值得换
    if (isWafBlockCode(code)) return context?.otherSiteAvailable !== false;

    // 账号级风控限制（11140）：该账号已被封锁，换号直接有效（调用方会先禁用受限账号再选下一个）
    if (isAccountRestrictedCode(code)) return true;

    // 请求体不合法：不是账号的问题
    if (status === 400) return false;

    // 401：本号会话/令牌失效，换号直接有效（是否计死由 refresh 求证归因）
    if (status === 401) return true;

    // 账号级问题：换号直接有效
    if (status === 429 || status === 402 || status === 404) return true;

    // 上游 5xx
    if (Number.isFinite(status) && status >= 500) return true;

    // 其它 4xx：请求本身有问题，换号没用
    if (Number.isFinite(status) && status >= 400) return false;

    // 认不出的错误（有 status 之外的异常）：保守起见换一次
    return true;
}

/**
 * 计算本次请求最多尝试几次
 *
 * 默认沿可用账号链试完（每个号最多一次）；显式配置了上限时按上限截断。
 * 单号池换号换不出新结果，直接返回 1，不白等一轮超时。
 *
 * @param {number} availableCount - 作用域内可用账号数
 * @param {number} [configured] - 配置的上限（环境变量）；未配置/非法时沿链试完
 * @returns {number} 实际尝试次数上限（含首次），最小 1
 */
export function resolveMaxAttempts(availableCount, configured) {
    const cap = Number.isFinite(configured) && configured > 0 ? Math.floor(configured) : Infinity;
    if (!Number.isFinite(availableCount) || availableCount <= 1) return 1;
    return Math.min(cap, availableCount);
}
