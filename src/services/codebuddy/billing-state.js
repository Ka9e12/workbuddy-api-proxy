/**
 * CodeBuddy 计费状态文件（billing_state.json）的读写。
 * 独立成模块，供 billing.js 与 credits-guard.js 共用，避免循环依赖。
 * @module services/codebuddy/billing-state
 */

import {readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, unlinkSync} from 'fs';
import {join} from 'path';
import logger from '../../utils/logger.js';

// 签到状态持久化目录（放在 .codebuddy 下，与凭证同级）
const BILLING_STATE_DIR = '.codebuddy';
const BILLING_STATE_FILE = 'billing_state.json';

/**
 * 读取签到/积分状态文件
 */
export function loadBillingState() {
    const file = join(process.cwd(), BILLING_STATE_DIR, BILLING_STATE_FILE);
    if (!existsSync(file)) return {};
    try {
        return JSON.parse(readFileSync(file, 'utf8'));
    } catch {
        return {};
    }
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
export function saveBillingState(state, {touchedKeys = null} = {}) {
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
