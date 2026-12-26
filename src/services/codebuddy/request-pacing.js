/**
 * 使用侧请求节流（风控防护）
 *
 * 社区复盘显示，被封号账号的典型请求形态是：单请求数百 KB 的大上下文、
 * 以 7–14 秒间隔连续猛打上游。上游的风控模型会把这种「机器式高频 + 大请求」
 * 识别为异常客户端。本模块在请求发出前做两件事，均不改变选号与粘性调度：
 *   1. 同一账号两次上游请求之间至少间隔 minIntervalMs；
 *   2. 大请求（请求体字节数 >= largeRequestBytes）发送前，或上一次请求是大请求时，
 *      额外等待 largeRequestDelayMs。
 *
 * 只做「等待」，不做换号——上游前缀缓存按账号存放，换号会让缓存命中率骤降、
 * 计费暴涨（参考 workbuddy-manager 0046 的教训）。
 *
 * 所有阈值可用环境变量覆盖；默认值刻意很轻（50ms / 256KiB / 300ms），
 * 设为 0 即完全还原改动前的无节流行为。
 * @module services/codebuddy/request-pacing
 */

import {intEnv} from '../../utils/env.js';
import logger from '../../utils/logger.js';

export const DEFAULT_MIN_REQUEST_INTERVAL_MS = 50;
export const DEFAULT_LARGE_REQUEST_BYTES = 262144; // 256 KiB，与 workbuddy-manager 的 large_request_bytes 默认一致
export const DEFAULT_LARGE_REQUEST_DELAY_MS = 300;

/**
 * 读取当前节流配置（每次请求时读取，便于测试与运行时调整）
 * @returns {{minIntervalMs:number, largeRequestBytes:number, largeRequestDelayMs:number}}
 */
export function resolvePacingConfig() {
    return {
        minIntervalMs: intEnv('CODEBUDDY_MIN_REQUEST_INTERVAL_MS', {default: DEFAULT_MIN_REQUEST_INTERVAL_MS, min: 0, max: 600000}),
        largeRequestBytes: intEnv('CODEBUDDY_LARGE_REQUEST_BYTES', {default: DEFAULT_LARGE_REQUEST_BYTES, min: 0, max: 1073741824}),
        largeRequestDelayMs: intEnv('CODEBUDDY_LARGE_REQUEST_DELAY_MS', {default: DEFAULT_LARGE_REQUEST_DELAY_MS, min: 0, max: 600000})
    };
}

// 没有 user_id 的临时凭证对象（单测/内部调用）按对象身份分配独立节流键，避免互相排队
const anonymousKeys = new WeakMap();
let anonymousSeq = 0;

/**
 * 节流键：按账号隔离（同一账号的请求互相排队，不同账号互不影响）
 * @param {Object} credential
 * @returns {string}
 */
export function pacingKeyForCredential(credential) {
    const uid = credential?.user_id || credential?.user_info?.email || credential?.email || '';
    if (uid) return String(uid);
    if (credential && typeof credential === 'object') {
        let key = anonymousKeys.get(credential);
        if (!key) {
            anonymousSeq += 1;
            key = `anonymous:${anonymousSeq}`;
            anonymousKeys.set(credential, key);
        }
        return key;
    }
    return 'unknown';
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 按账号串行化并节流的请求节拍器
 */
export class RequestPacer {
    constructor() {
        /** @type {Map<string, number>} 每个账号上一次请求发出的时间戳 */
        this.lastRequestAt = new Map();
        /** @type {Map<string, boolean>} 每个账号上一次请求是否为大请求 */
        this.lastWasLarge = new Map();
        /** @type {Map<string, Promise<any>>} 每个账号的排队链 */
        this.queues = new Map();
        /** @type {Map<string, {requests:number, largeRequests:number, totalWaitMs:number}>} */
        this.stats = new Map();
    }

    /**
     * 申请发送许可：同一账号的调用会按顺序排队，保证相邻两次发出间隔满足配置。
     * 永不 reject。
     * @param {string} key - 账号节流键
     * @param {Object} [options]
     * @param {number} [options.bytes] - 本次请求体字节数
     * @returns {Promise<{waitedMs:number, large:boolean, sentAt:number}>}
     */
    acquire(key, {bytes = 0} = {}) {
        const cfg = resolvePacingConfig();
        const k = key || 'unknown';
        const prev = this.queues.get(k) || Promise.resolve();
        const next = prev.then(async () => {
            const large = cfg.largeRequestBytes > 0 && bytes >= cfg.largeRequestBytes;
            const lastAt = this.lastRequestAt.get(k) || 0;
            const lastLarge = this.lastWasLarge.get(k) === true;
            // 大请求前、或上一次是大请求时，用更大的间隔；否则用基础间隔
            const minGap = large || lastLarge ? Math.max(cfg.minIntervalMs, cfg.largeRequestDelayMs) : cfg.minIntervalMs;
            const wait = Math.max(0, lastAt + minGap - Date.now());
            if (wait > 0) {
                logger.debug(`[Pacing] 账号 ${k} 请求间隔不足，等待 ${wait}ms（large=${large}）`);
                await sleep(wait);
            }
            const sentAt = Date.now();
            this.lastRequestAt.set(k, sentAt);
            this.lastWasLarge.set(k, large);
            const s = this.stats.get(k) || {requests: 0, largeRequests: 0, totalWaitMs: 0};
            s.requests += 1;
            if (large) s.largeRequests += 1;
            s.totalWaitMs += wait;
            this.stats.set(k, s);
            return {waitedMs: wait, large, sentAt};
        });
        this.queues.set(k, next);
        next.then(() => {
            if (this.queues.get(k) === next) this.queues.delete(k);
        });
        return next;
    }

    /** 清空所有节流状态（测试用） */
    reset() {
        this.lastRequestAt.clear();
        this.lastWasLarge.clear();
        this.queues.clear();
        this.stats.clear();
    }

    /** 读取某账号的节流统计 */
    getStats(key) {
        return this.stats.get(key || 'unknown') || {requests: 0, largeRequests: 0, totalWaitMs: 0};
    }
}

// 进程级单例：所有上游聊天请求共用同一份节拍状态
export const requestPacer = new RequestPacer();
