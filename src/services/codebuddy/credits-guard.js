/**
 * 国际站积分保护
 *
 * 背景：国际站账号积分为 0 时，连免费的 v4.1-flash 也无法使用。
 * 规则：可用积分 ≤ 阈值时，该账号的计费模型（creditsValue>0，含 v4.1-flash-sg）不再被选中；
 * 免费模型（creditsValue===0，如 v4.1-flash）照常放行；全部国际站账号都进入保护时，计费模型请求
 * 返回错误（提示可改用免费模型），不自动降级；国内站不受影响。
 * 保护可在面板「积分与签到」卡片里开关（默认开启，存 billing_state._config.intlCreditsProtection）；
 * 环境变量阈值设 0 可全局关闭，优先级高于面板开关。
 *
 * 余额来源：.codebuddy/billing_state.json 的 available / creditsUpdated（面板刷新、签到、本模块校准都会更新）。
 * 每次请求结束按上游返回的实际消耗 usage.credit 即时扣减本地账本（见 recordDailyUsage 的扣减钩子）。
 *
 * 只在三种情况向上游查余额校准：
 *   1) 本地快照超过 1 小时（且准备用计费模型）；
 *   2) 余额进入观察区（阈值 < 余额 ≤ 观察区上限），观察区内按 8~12s 随机间隔校准；
 *   3) 面板刷新 / 签到后（由 billing.js 调 noteCreditsUpdated / refreshCreditsSnapshot）。
 * 同一账号并发校准合并成一次（single-flight）。查询失败保守按不可用处理，并在一段时间后重试。
 * @module services/codebuddy/credits-guard
 */

import {intEnv} from '../../utils/env.js';
import logger from '../../utils/logger.js';
import {basename} from 'path';
import {getCachedModelPricing, getModelPricing} from './api.js';
import {isIntl} from './billing-intl.js';
import {loadBillingState, saveBillingState} from './billing-state.js';

// 快照过期阈值：1 小时
const SNAPSHOT_STALE_MS = 60 * 60 * 1000;
// 观察区校准间隔：8~12s 随机抖动（用户担心 30s 反应不过来）
const WATCH_INTERVAL_MIN_MS = 8000;
const WATCH_INTERVAL_JITTER_MS = 4000;
// 查询失败后的重试间隔：避免每个请求都打一次失败的查询
const FAIL_RETRY_MS = 10 * 1000;
// 定价缓存 TTL：10 分钟
const PRICING_TTL_MS = 10 * 60 * 1000;

// 同一账号并发校准合并
const inFlight = new Map();
// 下次允许校准的时间（userId → 毫秒时间戳）
const nextCalibrateAt = new Map();
// 最近一次查询失败标记（userId → 毫秒时间戳）
const lastFailureAt = new Map();
// 定价最近一次尝试拉取的时间（realm → 毫秒时间戳）
const pricingFetchedAt = new Map();
const pricingInFlight = new Map();

function floorOf() {
    return intEnv('CODEBUDDY_INTL_CREDIT_FLOOR', {default: 5, min: 0});
}

/**
 * 面板开关是否开启（默认开启：配置缺省或未写该字段都视为开启，只有显式 false 才算关闭）
 * @returns {boolean}
 */
export function isIntlCreditsProtectionEnabled() {
    const state = loadBillingState();
    return state._config?.intlCreditsProtection !== false;
}

/**
 * 写入面板开关（持久化到 billing_state._config，重启后保留）
 * @param {boolean} enabled
 */
export function setIntlCreditsProtectionEnabled(enabled) {
    const state = loadBillingState();
    state._config = {...state._config, intlCreditsProtection: enabled === true};
    saveBillingState(state);
}

// 保护是否实际生效：面板开关开启且阈值 > 0
function protectionActive() {
    return isIntlCreditsProtectionEnabled() && floorOf() > 0;
}

function watchOf() {
    // 观察区上限默认取阈值的 3 倍：阈值调大时观察区跟着放大，避免观察区落在阈值以内形同虚设
    const floor = floorOf();
    return intEnv('CODEBUDDY_INTL_CREDIT_WATCH', {default: floor > 0 ? floor * 3 : 0, min: 0});
}

/**
 * 模型是否计费：creditsValue===0 → false（免费）；creditsValue>0 → true（计费）；
 * 定价未知（缓存缺失/模型不在列表/倍率无法解析）→ null（未知，不拦，避免误伤免费模型）
 * 只做精确 id 匹配：不能把 flash-sg 前缀匹配到免费的 flash 上，否则 sg 会被误判免费。
 * @param {'cn'|'intl'} realm
 * @param {string} model
 * @returns {boolean|null}
 */
export function isModelBillable(realm, model) {
    const list = getCachedModelPricing(realm);
    if (!Array.isArray(list)) return null;
    const name = String(model || '');
    const item = list.find((m) => m.id === name);
    if (!item) return null;
    if (item.creditsValue === 0) return false;
    if (item.creditsValue > 0) return true;
    return null;
}

/**
 * 同步判定某凭证的某模型当前是否被积分保护拦截
 * 注意：无快照/未知时返回 false（不误拦，首请求先放行、由请求前校准补快照）；
 * 查询失败保守按不可用处理，直到下一次校准成功或面板刷新。
 * @param {Object} credential
 * @param {string} model
 * @returns {boolean}
 */
export function isCredentialBlocked(credential, model) {
    const floor = floorOf();
    if (floor <= 0) return false;
    if (!credential || !isIntl(credential)) return false;
    // 仅明确计费的模型才受保护；免费模型与定价未知的模型一律放行
    if (model && isModelBillable('intl', model) !== true) return false;
    // 面板开关关闭：完全不拦截（选号热路径，开关与余额快照共用同一次读盘）
    const state = loadBillingState();
    if (state._config?.intlCreditsProtection === false) return false;
    const userId = credential.user_id || 'unknown';
    const failedAt = lastFailureAt.get(userId);
    // 查询失败保守按不可用处理，直到下一次校准成功或面板刷新
    if (failedAt) return true;
    const rec = state[userId];
    if (!rec || rec.available === null || rec.available === undefined) return false;
    const available = Number(rec.available);
    if (!Number.isFinite(available)) return false;
    return available <= floor;
}

/**
 * 确保国际站模型定价缓存已填充（TTL 内不重复拉取）
 * @param {Object} credential
 */
export async function ensurePricing(credential) {
    if (!credential || !isIntl(credential)) return;
    const now = Date.now();
    const fetchedAt = pricingFetchedAt.get('intl') || 0;
    if (now - fetchedAt < PRICING_TTL_MS) return;
    if (pricingInFlight.has('intl')) return pricingInFlight.get('intl');
    const p = (async () => {
        try {
            await getModelPricing(credential);
            pricingFetchedAt.set('intl', Date.now());
        } catch (err) {
            logger.warn(`[CodeBuddy credits-guard] 拉取国际站模型定价失败: ${err.message}`);
        } finally {
            pricingInFlight.delete('intl');
        }
    })();
    pricingInFlight.set('intl', p);
    return p;
}

/**
 * 判断该账号此刻是否需要向上游校准余额
 * @param {Object} rec - billing_state 中的账号记录
 * @returns {boolean}
 */
function needsCalibration(rec) {
    const now = Date.now();
    const floor = floorOf();
    const watch = watchOf();
    // 上次查询失败：按重试间隔再试
    if (lastFailureAt.has(rec.userId)) {
        return now - lastFailureAt.get(rec.userId) >= FAIL_RETRY_MS;
    }
    const available = Number(rec?.available);
    const updatedAt = Number(rec?.creditsUpdated) || 0;
    // 没有快照（首次使用/快照损坏）：先校准一次再决定是否拦截
    const hasSnapshot = rec && rec.available !== null && rec.available !== undefined && Number.isFinite(available);
    if (!hasSnapshot) return true;
    if (available <= floor) return false;
    if (!updatedAt || now - updatedAt > SNAPSHOT_STALE_MS) return true;
    // 观察区：阈值 < 余额 ≤ 观察区上限（用户把 WATCH 设得比阈值小时按阈值兜底）
    if (available <= Math.max(watch, floor)) {
        const nextAt = nextCalibrateAt.get(rec.userId) || 0;
        if (now >= nextAt) return true;
    }
    return false;
}

/**
 * 向上游查询一次余额并写回快照；同一账号并发合并
 * @param {Object} credential
 */
async function calibrateOnce(credential) {
    const userId = credential.user_id || 'unknown';
    if (inFlight.has(userId)) return inFlight.get(userId);
    const p = (async () => {
        try {
            const {queryCredits} = await import('./billing.js');
            const summary = await queryCredits(credential);
            const now = Date.now();
            const state = loadBillingState();
            state[userId] = {...(state[userId] || {}), ...summary, creditsUpdated: now};
            saveBillingState(state, {touchedKeys: new Set([userId])});
            lastFailureAt.delete(userId);
            const available = Number(summary.available);
            // 上游确认余额已回到阈值之上：解除此前的余额冷却，让账号重新参与调度
            if (Number.isFinite(available) && available > floorOf()) {
                clearBalanceCooldownFor(userId);
            }
            if (Number.isFinite(available) && available > floorOf() && available <= watchOf()) {
                nextCalibrateAt.set(userId, now + WATCH_INTERVAL_MIN_MS + Math.floor(Math.random() * WATCH_INTERVAL_JITTER_MS));
            } else {
                nextCalibrateAt.delete(userId);
            }
        } catch (err) {
            lastFailureAt.set(userId, Date.now());
            logger.warn(`[CodeBuddy credits-guard] 校准积分失败 user=${userId}: ${err.message}`);
        } finally {
            inFlight.delete(userId);
        }
    })();
    inFlight.set(userId, p);
    return p;
}

/**
 * 需要时校准单个账号（单飞 + 间隔节流）
 * @param {Object} credential
 */
export async function maybeCalibrate(credential) {
    if (!credential || !isIntl(credential)) return;
    if (!protectionActive()) return;
    const userId = credential.user_id || 'unknown';
    if (inFlight.has(userId)) return inFlight.get(userId);
    const rec = {...(loadBillingState()[userId] || {}), userId};
    if (!needsCalibration(rec)) return;
    return calibrateOnce(credential);
}

/**
 * 请求前对作用域内国际站账号做定价准备与余额校准（并行）
 * @param {Object} opts
 * @param {Array<{filePath?:string,data?:Object}|Object>} opts.entries - 凭证条目（含 filePath 时按作用域过滤）
 * @param {string} opts.model
 * @param {string[]|null} [opts.allowedFilenames]
 */
export async function calibrateForRequest({entries = [], model, allowedFilenames = null} = {}) {
    if (!protectionActive()) return;
    const allowed = Array.isArray(allowedFilenames) ? new Set(allowedFilenames) : null;
    const intlCreds = [];
    for (const entry of entries) {
        const c = entry?.data || entry;
        if (!c || !c.bearer_token || !isIntl(c)) continue;
        if (allowed) {
            const file = entry?.filePath ? basename(entry.filePath) : (c.__filename || c._filename || '');
            if (!file || !allowed.has(file)) continue;
        }
        intlCreds.push(c);
    }
    if (intlCreds.length === 0) return;
    await Promise.all(intlCreds.map((c) => ensurePricing(c)));
    // 仅明确计费的模型需要校准余额；免费或定价未知时跳过
    if (model && isModelBillable('intl', model) !== true) return;
    await Promise.all(intlCreds.map((c) => maybeCalibrate(c)));
}

/**
 * 单个账号的模型请求前校准（聚合链路用；观察区/过期才真正查询）
 * @param {{filePath?:string,data?:Object}|Object} entry - 凭证条目或凭证数据
 * @param {string} model
 */
export async function calibrateForModel(entry, model) {
    if (!protectionActive()) return;
    const c = entry?.data || entry;
    if (!c || !c.bearer_token || !isIntl(c)) return;
    await ensurePricing(c);
    if (model && isModelBillable('intl', model) !== true) return;
    await maybeCalibrate(c);
}

/**
 * 面板刷新 / 签到后更新余额快照（清失败标记、重置观察区节流）
 * @param {string} userId
 * @param {Object} summary - queryCredits 的返回值
 */
export function noteCreditsUpdated(userId, summary) {
    if (!userId) return;
    lastFailureAt.delete(userId);
    nextCalibrateAt.delete(userId);
    // 面板刷新 / 签到后余额已回到阈值之上：解除此前的余额冷却
    const available = Number(summary?.available);
    if (Number.isFinite(available) && available > floorOf()) {
        clearBalanceCooldownFor(userId);
    }
}

/**
 * 通知 token manager 解除该账号的 balance 冷却（动态导入避免与 credential-store 的循环依赖）
 * @param {string} userId
 */
function clearBalanceCooldownFor(userId) {
    if (!userId) return;
    // 动态 import 异步执行，但不阻塞余额写入；失败只记日志
    import('./credential-store.js')
        .then(({credentialStore}) => credentialStore.getTokenManager()?.clearBalanceCooldown?.(userId))
        .catch((err) => logger.warn(`[CodeBuddy credits-guard] 解除余额冷却失败 user=${userId}: ${err.message}`));
}

/**
 * 按实际消耗扣减本地余额账本
 * 扣减后若快照还在 1 小时有效期内且余额进入观察区/阈值内，立即放行下一次校准（观察区按 8~12s 节流）
 * @param {string} userId
 * @param {number} credit
 */
export function recordSpend(userId, credit) {
    const amount = Number(credit);
    if (!userId || !Number.isFinite(amount) || amount <= 0) return;
    const state = loadBillingState();
    const rec = state[userId];
    if (!rec || rec.available === null || rec.available === undefined) return;
    const available = Number(rec.available);
    if (!Number.isFinite(available)) return;
    state[userId] = {...rec, available: Math.max(0, available - amount)};
    saveBillingState(state, {touchedKeys: new Set([userId])});
}
