/**
 * CodeBuddy 积分余额查询与每日签到
 * 通过腾讯云计费接口查询账号剩余积分、查询/执行每日签到。
 * @module services/codebuddy/billing
 *
 * 背景
 * ----
 * CodeBuddy 个人版账号的积分与签到走腾讯云计费接口（www.codebuddy.cn），
 * 与聊天接口（copilot.tencent.com）是两套独立的后端。
 *
 * 设计原则
 * -------
 * - 独立模块，不影响聊天请求主链路；查询/签到只读凭证，不参与凭证轮换。
 * - 积分精确值优先取 Precise 字段（含小数），仅对"当前周期"（Cycle）额度求和。
 * - 签到幂等：以当日 checkin_date 持久化为准，避免重复签到；失败按冷却间隔重试。
 * - 签到同时支持国内站与国际站：国内站走腾讯云计费签到接口，国际站走
 *   billing-intl.js 的每日签到 + 每日活跃奖励链路；企业站跳过。
 */

import {readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, unlinkSync} from 'fs';
import {join} from 'path';
import logger from '../../utils/logger.js';
import {request, readBody} from '../../utils/http-client.js';
import {credentialStore} from './credential-store.js';
import {isIntl, performIntlDaily, queryIntlCheckinStatus} from './billing-intl.js';

// 计费接口路径（与聊天接口域名不同；国内站为 www.codebuddy.cn，国际站为 www.codebuddy.ai，
// 域名由 billingBaseFor 按账号所属区域解析，路径两边一致）
const BILLING_PATH = '/v2/billing/meter/';

// 签到状态持久化目录（放在 .codebuddy 下，与凭证同级）
const BILLING_STATE_DIR = '.codebuddy';
const BILLING_STATE_FILE = 'billing_state.json';

// 积分快照的"待刷新"阈值（毫秒）：10 分钟
const CREDITS_STALE_MS = 10 * 60 * 1000;

// 21A 权益（新手礼包/异常补偿）状态端点：注意**没有 /v2 前缀**，带 /v2 会 404。
// 与积分接口同域同头，但路径挂在 /billing/meter/ 下。
const BENEFIT_STATUS_PATHS = {
    compensation: '/billing/meter/compensation-status',
    gift: '/billing/meter/check-gift-claimed'
};

const BENEFIT_TITLES = {
    compensation: '模型服务异常补偿',
    gift: '新人首月赠送'
};

// 21A 权益临期阈值：3 天内到期视为临期
export const BENEFIT_URGENT_DAYS = 3;

// 21A 权益状态缓存：活动状态不会频繁变化，面板轮询时避免每号每轮都打两个只读请求
export const BENEFIT_CACHE_MS = 30 * 60 * 1000;

// 按账号缓存权益查询结果（进程内，不落盘）
const benefitCache = new Map();

/**
 * 解析数值为非负 number；非法值按 0 处理
 */
function parseNumber(value) {
    if (typeof value === 'boolean') return 0;
    const n = Number(value);
    if (!Number.isFinite(n)) return 0;
    return n < 0 ? 0 : n;
}

/**
 * 解析上游的周期结束时间
 *
 * CycleEndTime 是 "YYYY-MM-DD HH:mm:ss" 的北京时间字符串，与 DeductionEndTime
 * 的毫秒时间戳不是同一种编码，必须显式按 +08:00 解析——否则在非中国时区的
 * 机器上会偏几个小时，月初/月末的边界判断就会错。
 *
 * @param {*} value
 * @returns {number} 毫秒时间戳；无法解析时返回 0
 */
function parseCycleEnd(value) {
    if (!value || typeof value !== 'string') return 0;
    const ms = Date.parse(value.trim().replace(' ', 'T') + '+08:00');
    return Number.isFinite(ms) ? ms : 0;
}

/**
 * 解析积分包当前周期的起始时间（CycleStartTime）
 * 与 CycleEndTime 同一编码（北京时间字符串），解析失败返回 0。
 * 包周期的起点就是这笔额度「刷新」的时刻，本月账本要从它开始算。
 */
function parseCycleStart(value) {
    if (!value || typeof value !== 'string') return 0;
    const ms = Date.parse(value.trim().replace(' ', 'T') + '+08:00');
    return Number.isFinite(ms) ? ms : 0;
}

/**
 * 从积分包列表汇总月度额度账本
 *
 * 口径按**包自己的周期**切分，不是按"当前持有量"，也不是死板的自然月：
 * - 本月领取额度 = 当前周期内活跃的所有包面额之和
 * - 本月已花费   = 这些包里已经用掉的
 * - 本月剩余     = 这些包里还剩的
 * 三者天然闭环（领取 = 已花 + 剩余），且不受往月存量干扰。
 *
 * 「当前周期」= 包自己的 [CycleStartTime, CycleEndTime)：订阅包（体验版/Free Plan）
 * 是每月 1 日刷新，自然月；签到/裂变包是领取起约 30 天，每个包刷新日各自不同。
 * 以前按 CreateTime 的月份切，导致上月领取、本月仍在用的包被算进上月，
 * 本月已花费漏账、本月累计领取也少算——用户要求按刷新日起算，改为周期判定。
 *
 * @param {Array} packages - get-user-resource 返回的 Accounts 数组
 * @param {Date} [now] - 用于确定"本月"，测试可注入
 * @returns {{month, monthLabel, remaining, capacity, used, packages, available, availablePackages, soonestExpiry, allTime}}
 */
export function summarizePackages(packages, now = new Date()) {
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1).getTime();
    const monthEnd = new Date(now.getFullYear(), now.getMonth() + 1, 1).getTime();
    const nowMs = now.getTime();

    let remain = 0;
    let size = 0;
    let used = 0;
    let liveCount = 0;
    let monthCount = 0;
    let soonestExpiry = null;
    let soonestTs = Infinity;
    // 21A 临期提醒：72 小时内会作废的积分包（只含有余额且即将到期的包，按到期时间升序）。
    // 单个 soonestExpiry 只够画「最近一次作废」，提醒需要把所有快过期的钱都列出来，
    // 否则用户只看得到最早那一个，后面几批快过期的余额仍会被默默清零。
    const expiringPackages = [];
    const EXPIRING_WINDOW_MS = 72 * 60 * 60 * 1000;

    // 可用余额：账上现在真能花的部分（未过期且还有余额，不按领取月份过滤）。
    // 与本月口径的区别在月初最明显：上月领的包没花完，本月主卡若只算本月新领的
    // 会显示成 0，而实际上那笔钱还在账上、还能花。
    let available = 0;
    let availableCount = 0;

    // 全部口径（含往月）单独累计，供需要时对照
    let allCapacity = 0;
    let allRemaining = 0;
    let allUsed = 0;

    for (const p of packages) {
        // 当前周期额度用 Cycle 前缀字段，精确值优先
        const prefix = ('CycleCapacityRemainPrecise' in p || 'CycleCapacityRemain' in p) ? 'Cycle' : '';
        const field = (name, def) => {
            const precise = p[`${prefix}${name}Precise`];
            const plain = p[`${prefix}${name}`];
            if (precise !== undefined && precise !== null) return parseNumber(precise);
            if (plain !== undefined && plain !== null) return parseNumber(plain);
            return def;
        };
        const capacity = field('CapacitySize', 0);
        if (capacity <= 0) continue; // 非额度包，不参与账本
        const r = Math.min(field('CapacityRemain', capacity), capacity);
        const u = field('CapacityUsed', Math.max(0, capacity - r));

        allCapacity += capacity;
        allRemaining += r;
        allUsed += u;

        // 本月账本按「包刷新日」归属：订阅包（体验版/Free Plan）刷新日是每月 1 日，
        // 裂变/签到包刷新日是领取时刻，都在 CycleStartTime 里。用 CreateTime 判月份
        // 会把每月 1 日刷新的订阅包算进领取当月（如 5 月），本月领取/已花全漏掉。
        const cycleStart = parseCycleStart(p.CycleStartTime);
        const createdAt = Number(p.CreateTime) || 0;
        const anchor = cycleStart || createdAt;
        const isThisMonth = anchor >= monthStart && anchor < monthEnd;
        if (isThisMonth) {
            monthCount++;
            remain += r;
            size += capacity;
            used += u;
        }

        // 最近作废：只看还有余额的包。往月的包也可能还有余额，
        // 它们同样是"会过期的钱"，所以这里不按月份过滤。
        if (r > 0) {
            liveCount++;
            // 订阅型包（国际站 Free Plan、国内体验版）的 DeductionEndTime 是订阅到期日
            // （数年之后），额度实际按 Cycle 每月重置，所以"这笔额度什么时候清零"要看
            // CycleEndTime。独立包（签到包、Bonus Pack）两个字段只差几秒，不能当成
            // 订阅型——否则国内站签到包会被误标成"本月额度清零"。
            // 阈值取 1 天：独立包的差值在秒级，订阅型在年级，中间没有模糊地带。
            const cycleEnd = parseCycleEnd(p.CycleEndTime);
            const dedEnd = Number(p.DeductionEndTime) || 0;
            const cycleBased = Boolean(cycleEnd) && (!dedEnd || Math.abs(dedEnd - cycleEnd) > 86400000);
            const expiry = cycleBased ? cycleEnd : (dedEnd || cycleEnd || 0);
            // 没有作废时间（长期有效）或还没到期，才算现在能花
            if (!expiry || expiry > now.getTime()) {
                available += r;
                availableCount++;
            }
            if (expiry > now.getTime() && expiry < soonestTs) {
                soonestTs = expiry;
                soonestExpiry = {
                    at: expiry,
                    daysLeft: (expiry - now.getTime()) / 86400000,
                    name: p.PackageName || '积分包',
                    remain: r,
                    // 到期时间来自周期而非包级：面板据此区分"本月额度清零"和"积分包作废"
                    cycleBased
                };
            }
            if (expiry > now.getTime() && expiry - now.getTime() <= EXPIRING_WINDOW_MS) {
                expiringPackages.push({
                    at: expiry,
                    hoursLeft: (expiry - now.getTime()) / 3600000,
                    daysLeft: (expiry - now.getTime()) / 86400000,
                    name: p.PackageName || '积分包',
                    remain: r,
                    cycleBased
                });
            }
        }
    }

    return {
        month: `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`,
        monthLabel: `${now.getMonth() + 1} 月`,
        // 本月口径（面板主展示）
        remaining: remain,
        capacity: size,
        used,
        packages: monthCount,
        // 余额分布（含往月仍有余的包）
        livePackages: liveCount,
        // 当前可用余额（未过期、还有余额；主卡展示这个）
        available,
        availablePackages: availableCount,
        soonestExpiry,
        // 72 小时内会作废的包（升序），供临期提醒使用
        expiringPackages: expiringPackages.sort((a, b) => a.at - b.at),
        allTime: {
            capacity: allCapacity,
            remaining: allRemaining,
            used: allUsed
        }
    };
}

/**
 * 读取签到/积分状态文件
 */
function loadBillingState() {
    const file = join(process.cwd(), BILLING_STATE_DIR, BILLING_STATE_FILE);
    if (!existsSync(file)) return {};
    try {
        return JSON.parse(readFileSync(file, 'utf8'));
    } catch {
        return {};
    }
}

/**
 * 按「最近作废积分包」给账号排序：soonestExpiry 越早到期的账号越靠前
 *
 * 通用规则：不绑定站点或模型，直接复用积分快照里 summarizePackages 算出的
 * soonestExpiry；已过期或无快照的账号不参与排序。
 * @param {number} [now=Date.now()]
 * @returns {string[]} 按到期时间升序的 user_id 列表
 */
export function getPreferredFallbackUserIds(now = Date.now()) {
    const state = loadBillingState();
    const items = [];
    for (const [userId, rec] of Object.entries(state)) {
        if (!rec || typeof rec !== 'object') continue;
        const at = Number(rec.soonestExpiry?.at);
        if (!Number.isFinite(at) || at <= now) continue;
        items.push({userId, at});
    }
    items.sort((a, b) => a.at - b.at);
    return items.map((item) => item.userId);
}

/**
 * 保存签到/积分状态文件（按 user_id 记录）
 * 清理旧版定时签到方案遗留的 autoCheckinEnabled/checkinTime 字段，
 * 保留 autoCheckinOnStartup（启动自动签到开关）
 *
 * 并发防护（PM2 多 worker + 独立定时脚本同时写）：
 * - 写前重读磁盘并合并：只覆盖本次声明触碰的 user 键（touchedKeys），其余键与 _config/_schedule 保留磁盘版本
 * - 原子写：先写 .tmp.<pid> 再 rename，避免读侧读到半截 JSON（那会丢幂等标记）
 * 注意：幂等的真正守卫是上游状态（performCheckin 先查上游），本地文件只是省一次网络调用，
 * 因此并发最坏后果是多打几次只读查询，不会重复领奖。
 *
 * @param {Object} state - 待写入的状态对象
 * @param {Object} [opts]
 * @param {Set<string>} [opts.touchedKeys] - 本次改动的 user 键集合；未提供时视为写入全部（兼容旧调用）
 */
function saveBillingState(state, {touchedKeys = null} = {}) {
    // 清理旧版定时器遗留字段，避免无意义数据持续占用
    if (state && typeof state === 'object' && state._config) {
        delete state._config.autoCheckinEnabled;
        delete state._config.checkinTime;
    }
    const dir = join(process.cwd(), BILLING_STATE_DIR);
    if (!existsSync(dir)) mkdirSync(dir, {recursive: true});
    const file = join(dir, BILLING_STATE_FILE);

    // 一律写前重读磁盘：本进程持有的 state 是"进入函数前的快照"，在多 worker / 定时脚本
    // 并发场景下可能已过期。只把本次真正改动的部分覆盖上去，其余保留磁盘版本。
    // - 传了 touchedKeys：只覆盖这些 user 键（签到流程）
    // - 未传 touchedKeys：调用方只改 _config/_schedule，user 键一律保留磁盘版本
    let merged = state;
    if (state && typeof state === 'object') {
        const disk = loadBillingState();
        merged = {...disk};
        for (const key of Object.keys(state)) {
            if (key === '_config' || key === '_schedule' || key === '_schedulePolicy') continue;
            if (touchedKeys === null) {
                // 未声明触碰范围：磁盘有新值就保留，避免用旧快照覆盖他人写入
                if (!(key in disk)) merged[key] = state[key];
            } else if (touchedKeys.has(key) || !(key in disk)) {
                merged[key] = state[key];
            }
        }
        // 配置段/调度段以内存版本为准（本进程刚读过/写过）
        if (state._config) merged._config = state._config;
        if (state._schedule) merged._schedule = state._schedule;
        if (state._schedulePolicy) merged._schedulePolicy = state._schedulePolicy;
    }

    const tmp = `${file}.tmp.${process.pid}`;
    try {
        writeFileSync(tmp, JSON.stringify(merged, null, 2), 'utf8');
        renameSync(tmp, file);
    } catch (err) {
        logger.error(`[CodeBuddy billing] 状态保存失败: ${err.message}`);
        try {
            if (existsSync(tmp)) unlinkSync(tmp);
        } catch {
            /* ignore */
        }
    }
}

/**
 * 构造计费接口请求头（复用聊天请求的凭证字段）
 */
function billingHeaders(credential) {
    return {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${credential.bearer_token}`,
        'X-User-Id': credential.user_id || '',
        'X-Domain': credential.domain || 'www.codebuddy.cn',
        'X-Product': 'SaaS',
        'X-Requested-With': 'XMLHttpRequest',
        'User-Agent': 'CLI/2.95.1'
    };
}

/**
 * 按凭证所属区域解析计费接口基址
 *
 * 国际站与国内站是两套后端，接口路径与返回结构完全一致，只有域名不同。
 * 用账号自己的 base_url / domain 判断，比写死更稳（企业站域名因企业而异）。
 * @param {Object} credential
 * @returns {string} 形如 https://www.codebuddy.cn/v2/billing/meter/
 */
function billingBaseFor(credential) {
    const origin = billingOriginFor(credential);
    return `${origin}${BILLING_PATH}`;
}

/**
 * 解析计费/权益接口的 origin（不带路径）
 *
 * 积分接口挂在 /v2/billing/meter/ 下，而权益状态/领取接口挂在 /billing/meter/ 下
 * （没有 /v2 前缀，带 /v2 会 404）。两者同域，所以共用 origin。
 * @param {Object} credential
 * @returns {string} 形如 https://www.codebuddy.cn
 */
function billingOriginFor(credential) {
    const baseUrl = String(credential?.base_url || '').trim();
    if (baseUrl) {
        try {
            return new URL(baseUrl).origin;
        } catch {
            // base_url 不合法就落到默认
        }
    }
    return 'https://www.codebuddy.cn';
}

/**
 * 调用计费接口并校验返回
 * @param {Object} credential
 * @param {string} path - 接口路径（如 get-user-resource）
 * @param {Object} body - 请求体
 * @returns {Promise<Object>} 返回 data 字段
 */
async function callBilling(credential, path, body = {}) {
    const response = await request(billingBaseFor(credential) + path, {
        method: 'POST',
        headers: billingHeaders(credential),
        body: JSON.stringify(body),
        timeout: 20000
    });

    if (response.status !== 200) {
        const err = new Error(`计费接口 ${path} 返回 HTTP ${response.status}`);
        err.status = response.status;
        throw err;
    }

    const raw = await readBody(response.body);
    let json;
    try {
        json = JSON.parse(raw);
    } catch {
        throw new Error(`计费接口 ${path} 返回非 JSON`);
    }

    if (!json || typeof json !== 'object' || json.code !== 0) {
        const code = json && typeof json === 'object' ? json.code : 'unknown';
        throw new Error(`计费接口 ${path} 返回错误 code=${code}`);
    }
    return json.data;
}

/**
 * 查询账号当前周期剩余积分
 *
 * 国内站（copilot.tencent.com / www.codebuddy.cn）与国际站（www.codebuddy.ai）
 * 走**同一个**计费接口与同一套字段，只是域名和 X-Domain 头不同，
 * 所以这里不按站点分支，直接复用。企业站没有个人资源包（TotalCount=0），
 * 会在下游表现为 0 额度，无需特殊处理。
 *
 * @param {Object} credential
 * @returns {Promise<{remaining:number, capacity:number, used:number, packages:number}>}
 */
export async function queryCredits(credential) {
    if (!credential || !credential.bearer_token) {
        throw new Error('缺少有效凭证');
    }
    if (!isBillableCredential(credential)) {
        throw new Error('该账号没有个人积分体系（企业站无个人资源包）');
    }

    const packages = [];
    const now = new Date();
    const begin = formatCNTime(now);
    const end = '2126-01-01 00:00:00';

    for (let page = 1; page <= 100; page++) {
        const data = await callBilling(credential, 'get-user-resource', {
            PageNumber: page,
            PageSize: 100,
            ProductCode: 'p_tcaca',
            Status: [0, 3],
            PackageEndTimeRangeBegin: begin,
            PackageEndTimeRangeEnd: end
        });

        let accounts;
        let total;
        try {
            accounts = data.Response.Data.Accounts;
            total = parseInt(data.Response.Data.TotalCount, 10);
            if (!Array.isArray(accounts) || total < 0) throw new Error('bad shape');
        } catch {
            throw new Error('积分数据格式异常');
        }

        packages.push(...accounts);
        if (packages.length >= total) break;
        if (accounts.length === 0) break;
    }

    return summarizePackages(packages);
}

/**
 * 解析上游权益时间字段（本地时间 `YYYY-MM-DD HH:MM:SS`，无时区）
 * 与计费接口的北京时间口径一致，按 +08:00 解析。
 * @param {*} raw
 * @returns {number} 毫秒时间戳；无法解析返回 0
 */
function parseBenefitTime(raw) {
    if (!raw || typeof raw !== 'string') return 0;
    const ms = Date.parse(raw.trim().replace(' ', 'T') + '+08:00');
    return Number.isFinite(ms) ? ms : 0;
}

/**
 * 把上游权益状态汇总成面板/CLI 可用的展示对象（纯函数，便于单测）
 *
 * 口径（与参考实现一致）：
 * - state：claimed 优先（活动结束后 claimed 仍为真）→ claimed；
 *   active 为真且未领 → claimable；否则 expired
 * - daysLeft：剩余天数向上取整，最小为 0
 * - urgent：仅可领且 daysLeft <= BENEFIT_URGENT_DAYS（3 天）
 * - 已领取/已过期的不进入「可领」列表，但保留在结果里供调试
 *
 * @param {Object<string, Object>} rawBenefits - {compensation?: data, gift?: data}
 * @param {number} [nowMs=Date.now()] - 当前毫秒时间戳
 * @returns {Array<{kind, title, active, claimed, creditNum, endsAtMs, daysLeft, state, urgent}>}
 */
export function summarizeBenefits(rawBenefits, nowMs = Date.now()) {
    const out = [];
    for (const kind of Object.keys(BENEFIT_STATUS_PATHS)) {
        const data = rawBenefits && rawBenefits[kind];
        if (!data || typeof data !== 'object') continue;
        const creditNum = Number(data.credit_num) || 0;
        const endsAtMs = parseBenefitTime(data.end_time);
        const daysLeft = endsAtMs ? Math.max(0, Math.ceil((endsAtMs - nowMs) / 86400000)) : null;
        const claimable = Boolean(data.active) && !data.claimed && creditNum > 0;
        let state = 'expired';
        if (data.claimed) state = 'claimed';
        else if (claimable) state = 'claimable';
        out.push({
            kind,
            title: BENEFIT_TITLES[kind] || kind,
            active: data.active === true,
            claimed: data.claimed === true,
            creditNum,
            endsAtMs,
            daysLeft,
            state,
            urgent: state === 'claimable' && daysLeft !== null && daysLeft <= BENEFIT_URGENT_DAYS
        });
    }
    return out;
}

/**
 * 查询单个账号的权益状态（未知补偿/新人礼包）
 *
 * 路径不带 /v2 前缀；两个端点并行读取，单个失败不影响另一个。
 * 结果带 30 分钟进程内缓存，避免面板轮询时每号每轮都打两个请求。
 * @param {Object} credential
 * @param {Object} [options]
 * @param {number} [options.now]
 * @param {boolean} [options.useCache=true]
 * @returns {Promise<{benefits: Array, updatedAt: number}>}
 */
export async function queryCredentialBenefits(credential, {now = Date.now(), useCache = true} = {}) {
    if (!credential || !credential.bearer_token) return {benefits: [], updatedAt: now};
    const cacheKey = credential.user_id || credential.email || credential.bearer_token.slice(-16);
    if (useCache) {
        const hit = benefitCache.get(cacheKey);
        if (hit && now - hit.updatedAt < BENEFIT_CACHE_MS) return hit;
    }

    const read = async (kind) => {
        try {
            const response = await request(billingOriginFor(credential) + BENEFIT_STATUS_PATHS[kind], {
                method: 'POST',
                headers: billingHeaders(credential),
                body: '{}',
                timeout: 20000
            });
            if (response.status !== 200) return undefined;
            const raw = await readBody(response.body);
            const json = JSON.parse(raw);
            if (!json || typeof json !== 'object' || json.code !== 0) return undefined;
            return json.data || {};
        } catch {
            // 单端点失败吞掉，不影响另一个；权益查询失败也不应拖垮积分查询
            return undefined;
        }
    };

    const [compensation, gift] = await Promise.all([read('compensation'), read('gift')]);
    const result = {
        benefits: summarizeBenefits({compensation, gift}, now),
        updatedAt: now
    };
    benefitCache.set(cacheKey, result);
    return result;
}

/**
 * 查询签到状态
 * 优先 checkin-activity-status（活动签到），404/405 回退 checkin-status
 * @returns {Promise<{active:boolean, checked:boolean, streakDays:number, dailyCredit:number}>}
 */
async function queryCheckinStatus(credential) {
    let data;
    try {
        data = await callBilling(credential, 'checkin-activity-status', {});
    } catch (err) {
        // 活动签到接口不存在（404）或方法不允许（405）时才回退基础签到接口；
        // 网络错误、5xx 等其它异常直接抛出，避免误判为"无签到活动"
        if (err.status === 404 || err.status === 405) {
            data = await callBilling(credential, 'checkin-status', {});
        } else {
            throw err;
        }
    }

    if (!data || typeof data !== 'object') {
        throw new Error('签到状态格式异常');
    }

    const toBool = (v) => v === true || v === 1 || v === 'true' || v === '1';
    const active = toBool(data.active);
    const checked = toBool(data.today_checked_in ?? data.todayCheckedIn);
    if (data.active === undefined && data.today_checked_in === undefined && data.todayCheckedIn === undefined) {
        throw new Error('签到状态缺少必要字段');
    }
    return {
        active,
        checked,
        streakDays: parseInt(data.streak_days || 0, 10),
        dailyCredit: parseNumber(data.daily_credit)
    };
}

/**
 * 判断是否为国内站凭证（签到、成长中心只在国内个人站有效）
 */
function isDomestic(credential) {
    const domain = String(credential.domain || '').toLowerCase();
    const baseUrl = String(credential.base_url || '').toLowerCase();
    return (
        domain.includes('codebuddy.cn') ||
        domain.includes('copilot.tencent.com') ||
        baseUrl.includes('copilot.tencent.com')
    ) && !domain.includes('workbuddy.ai');
}

/**
 * 判断凭证是否有"个人积分体系"（能查积分包）
 *
 * 国内站与国际站都有（同一个 get-user-resource 接口，字段也一致）。
 * 企业站没有个人资源包，上游会返回 TotalCount=0，查了也是空，直接排除。
 * @param {Object} credential
 * @returns {boolean}
 */
function isBillableCredential(credential) {
    if (!credential || !credential.bearer_token) return false;
    // 企业账号的积分在另一套接口上（get-enterprise-user-usage），这里不处理
    if (credential.enterprise_id || credential.enterpriseId) return false;
    const domain = String(credential.domain || '').toLowerCase();
    const baseUrl = String(credential.base_url || '').toLowerCase();
    return (
        domain.includes('codebuddy.cn') ||
        domain.includes('codebuddy.ai') ||
        domain.includes('workbuddy.ai') ||
        domain.includes('copilot.tencent.com') ||
        baseUrl.includes('codebuddy.cn') ||
        baseUrl.includes('codebuddy.ai') ||
        baseUrl.includes('workbuddy.ai') ||
        baseUrl.includes('copilot.tencent.com')
    );
}

/**
 * 执行签到（幂等：已签则直接返回）
 * @returns {Promise<{checked:boolean, message:string, dailyCredit:number}>}
 */
export async function performCheckin(credential) {
    if (!credential || !credential.bearer_token) {
        throw new Error('缺少有效凭证');
    }
    if (isIntl(credential)) {
        return performIntlDaily(credential);
    }
    if (!isDomestic(credential)) {
        throw new Error('仅支持国内站账号签到');
    }

    const status = await queryCheckinStatus(credential);
    if (status.checked) {
        return {checked: true, message: '今日已签到', dailyCredit: status.dailyCredit};
    }
    if (!status.active) {
        return {checked: false, message: '当前没有可参与的签到活动', dailyCredit: 0};
    }

    // 提交签到，随后再查一次确认
    await callBilling(credential, 'daily-checkin', {});
    const after = await queryCheckinStatus(credential);
    if (!after.checked) {
        throw new Error('签到已提交，但上游尚未确认，请稍后刷新');
    }
    return {checked: true, message: '签到成功', dailyCredit: after.dailyCredit};
}

/**
 * 获取北京时间的 HH:mm 字符串
 */
function formatCNTime(date) {
    return new Date(date.getTime() + 8 * 3600 * 1000).toISOString().slice(0, 19).replace('T', ' ');
}

/**
 * 获取北京时间当天日期（YYYY-MM-DD）
 */
function cnToday() {
    return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

/**
 * 获取所有国内站凭证（不参与轮换，独立遍历）
 */
export function getDomesticCredentials() {
    const tm = credentialStore.getTokenManager();
    return tm.credentials
        .map((c) => c.data)
        .filter((c) => c.bearer_token && isDomestic(c));
}

/**
 * 获取所有国际站个人凭证（签到 + 活跃用；排除企业账号）
 */
export function getIntlCredentials() {
    const tm = credentialStore.getTokenManager();
    return tm.credentials
        .map((c) => c.data)
        .filter((c) => c.bearer_token && isIntl(c) && !c.enterprise_id && !c.enterpriseId);
}

/**
 * 获取所有能查积分的凭证（国内站 + 国际站）
 *
 * 这个给面板的「积分与签到」用——积分本身两边都有。
 * @returns {Array}
 */
export function getBillableCredentials() {
    const tm = credentialStore.getTokenManager();
    return tm.credentials
        .map((c) => c.data)
        .filter((c) => isBillableCredential(c));
}

/**
 * 读取"启动时自动签到与成长日常"开关（默认开启）
 *
 * 默认开启的理由：这是本项目对签到/成长的**唯一自动化入口**——不注册系统计划任务，
 * 只在服务启动时跑一次。若默认关闭，绝大多数用户永远不会签到。
 * 仅当用户显式在面板取消勾选（存 false）时才跳过。
 */
export function getStartupCheckinConfig() {
    const state = loadBillingState();
    return state._config?.autoCheckinOnStartup !== false;
}

/**
 * 设置"启动自动签到"开关
 * @param {boolean} enabled
 */
export function setStartupCheckinConfig(enabled) {
    const state = loadBillingState();
    state._config = {...state._config, autoCheckinOnStartup: enabled === true};
    saveBillingState(state);
}

/**
 * 记录一次调度运行（供面板展示"最近一次补跑时间"）
 * @param {string} kind - 'startup' | 'checkin' | 'growth'
 * @param {Object} [extra]
 */
export function recordScheduleRun(kind, extra = {}) {
    const state = loadBillingState();
    state._schedule = {
        ...(state._schedule || {}),
        [`last${kind.charAt(0).toUpperCase()}${kind.slice(1)}Run`]: Date.now(),
        ...extra
    };
    saveBillingState(state);
}

/**
 * 读取调度状态（供面板展示）
 * @returns {Object}
 */
export function getScheduleState() {
    const state = loadBillingState();
    return state._schedule || {};
}

/**
 * 读取定时任务治理策略状态（失败退避 / 429 暂停）
 * @returns {Object}
 */
export function getSchedulePolicy() {
    const state = loadBillingState();
    const policy = state._schedulePolicy;
    return policy && typeof policy === 'object' ? policy : {};
}

/**
 * 保存定时任务治理策略状态（写前重读合并，只覆盖 _schedulePolicy 段）
 * @param {Object} policy
 */
export function saveSchedulePolicy(policy) {
    const state = loadBillingState();
    state._schedulePolicy = policy && typeof policy === 'object' ? policy : {};
    saveBillingState(state);
}

/**
 * 遍历所有凭证执行签到（幂等：本地 checkinDate 日粒度 + performCheckin 内部再查上游）
 * 国内站走国内签到；国际站走每日签到 + 每日活跃奖励。
 * @param {Object} [opts]
 * @param {boolean} [opts.force=false] - true 时忽略"启动自动签到"开关门控
 *   （供独立定时脚本使用：定时任务本身就是显式意图，不应再受启动开关限制）
 * @param {Function} [opts.onItem] - 每完成一个账号回调一次 (result, index, total)，
 *   供批量签到以 NDJSON 逐行回填进度；回调异常不影响签到流程
 * @param {Function} [opts.shouldStop] - 返回 true 时在下一个账号前中止（客户端取消批量签到）
 * @returns {Promise<Array<{userId, checked, message}>>}
 */
export async function checkinAllDomestic({force = false, onItem, shouldStop} = {}) {
    // 非强制且开关关闭则跳过
    if (!force && !getStartupCheckinConfig()) {
        return [];
    }

    const today = cnToday();
    const state = loadBillingState();
    const credentials = [...getDomesticCredentials(), ...getIntlCredentials()];
    const results = [];
    const touched = new Set();

    // 回调只用于进度回填，任何异常都不能中断签到流程
    const emit = (result, index) => {
        if (typeof onItem !== 'function') return;
        try {
            onItem(result, index, credentials.length);
        } catch {
            // 忽略进度回调异常
        }
    };

    for (let i = 0; i < credentials.length; i++) {
        if (typeof shouldStop === 'function' && shouldStop()) break;
        const cred = credentials[i];
        const userId = cred.user_id || 'unknown';
        const rec = state[userId] || {};
        // 今日已签，跳过；国际站还要活跃链路也完成才算今日任务结束
        const intl = isIntl(cred);
        if (rec.checkinDate === today && (!intl || rec.intlActivityDate === today)) {
            const skipped = {userId, checked: true, message: '今日已签到，跳过'};
            results.push(skipped);
            emit(skipped, i);
            continue;
        }

        try {
            // 国际站：今日活跃已完成但签到奖励尚未确认时，只补领奖励，不重跑活跃链路
            const result =
                intl && rec.intlActivityDate === today
                    ? await performIntlDaily(cred, {skipActivity: true})
                    : await performCheckin(cred);
            const item = {userId, checked: result.checked, message: result.message};
            const nextRec = {...rec, lastCheckinResult: item.message};
            // 国际站：claimOk=false 表示每日奖励未确认领取，不写 checkinDate，留待同日重试
            if (result.claimOk === undefined || result.claimOk) nextRec.checkinDate = today;
            if (result.activityDone) nextRec.intlActivityDate = today;
            state[userId] = nextRec;
            results.push(item);
            touched.add(userId);
            logger.info(`[CodeBuddy billing] 签到 user=${userId}: ${result.message}`);
            emit(item, i);
        } catch (err) {
            const item = {userId, checked: false, message: err.message};
            state[userId] = {...rec, lastCheckinResult: err.message};
            results.push(item);
            touched.add(userId);
            logger.warn(`[CodeBuddy billing] 签到失败 user=${userId}: ${err.message}`);
            emit(item, i);
        }
    }

    // 统一写一次文件（避免循环内频繁读写）；只声明本次触碰的 user 键，保护其他进程的写入
    saveBillingState(state, {touchedKeys: touched});
    return results;
}

/**
 * 启动时签到检查：遍历所有国内站凭证，对当天未签到的账号执行补签。
 * 幂等：以 billing_state.json 里的 checkinDate 为准，今天已签则跳过。
 * 受"启动自动签到"开关控制（关闭则不执行）。
 *
 * @returns {Promise<Array<{userId, checked, message}>>}
 */
export async function checkinOnStartup() {
    return checkinAllDomestic({force: false});
}

/**
 * 查询所有凭证的积分与签到状态（供管理面板展示）
 * 串行处理各账号（避免并发修改共享 state），最后统一写一次文件
 * @returns {Promise<Array<{userId, remaining, capacity, used, packages, checkinDate, checkedToday, stale, error}>>}
 */
export async function queryAllBillingStatus() {
    const state = loadBillingState();
    const today = cnToday();
    // 国内站 + 国际站：积分两边都有，签到两边都支持（国际站另有每日活跃奖励）
    const credentials = getBillableCredentials();
    const results = [];

    for (const cred of credentials) {
        const userId = cred.user_id || 'unknown';
        const rec = state[userId] || {};
        const intl = isIntl(cred);
        const domestic = isDomestic(cred);
        // 国际站现在也支持签到 + 每日活跃奖励
        const supportsCheckin = domestic || intl;
        const entry = {
            userId,
            email: cred.user_info?.preferred_username || cred.user_info?.email || userId,
            // 站点标识：国内站与国际站的积分是两套独立的账，面板按它分组统计
            realm: intl ? 'intl' : 'cn',
            supportsCheckin,
            remaining: rec.remaining ?? null,
            capacity: rec.capacity ?? null,
            used: rec.used ?? null,
            packages: rec.packages ?? null,
            available: rec.available ?? null,
            availablePackages: rec.availablePackages ?? null,
            soonestExpiry: rec.soonestExpiry ?? null,
            // 21A：72 小时内会作废的积分包列表（旧快照无此字段时按空数组处理）
            expiringPackages: Array.isArray(rec.expiringPackages) ? rec.expiringPackages : [],
            // 21A：权益（新人礼包等）状态；仅国内个人站有，查询失败时为空数组
            benefits: [],
            month: rec.month ?? null,
            monthLabel: rec.monthLabel ?? null,
            allTime: rec.allTime ?? null,
            creditsUpdated: rec.creditsUpdated || 0,
            checkinDate: rec.checkinDate || null,
            checkedToday: rec.checkinDate === today,
            stale: !rec.creditsUpdated || Date.now() - rec.creditsUpdated > CREDITS_STALE_MS,
            lastCheckinResult: rec.lastCheckinResult || null,
            error: null
        };

        try {
            const summary = await queryCredits(cred);
            entry.remaining = summary.remaining;
            entry.capacity = summary.capacity;
            entry.used = summary.used;
            entry.packages = summary.packages;
            entry.available = summary.available;
            entry.availablePackages = summary.availablePackages;
            entry.soonestExpiry = summary.soonestExpiry;
            entry.expiringPackages = summary.expiringPackages || [];
            entry.month = summary.month;
            entry.monthLabel = summary.monthLabel;
            entry.allTime = summary.allTime;
            entry.creditsUpdated = Date.now();
            entry.stale = false;
            state[userId] = {...state[userId], ...summary, creditsUpdated: Date.now()};
        } catch (err) {
            entry.error = err.message;
        }

        // 签到状态：国内站查国内接口，国际站查国际站活动状态
        if (supportsCheckin) {
            try {
                const status = domestic ? await queryCheckinStatus(cred) : await queryIntlCheckinStatus(cred);
                if (status.checked) {
                    entry.checkinDate = today;
                    entry.checkedToday = true;
                    state[userId] = {...state[userId], checkinDate: today};
                }
            } catch {
                // 忽略签到状态查询失败
            }

            // 21A：权益状态（新人礼包/异常补偿）同样只有国内个人站有
            if (domestic) {
                try {
                    const benefitResult = await queryCredentialBenefits(cred);
                    entry.benefits = benefitResult.benefits;
                } catch {
                    // 权益查询失败不影响积分展示
                }
            }
        }

        results.push(entry);
    }

    // 统一写一次文件，避免循环内频繁读写及并发覆盖
    // 必须声明 touchedKeys：否则 saveBillingState 会保留磁盘旧值，积分快照永远落不了盘
    saveBillingState(state, {touchedKeys: new Set(credentials.map((c) => c.user_id || 'unknown'))});
    return results;
}
