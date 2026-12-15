#!/usr/bin/env node
/**
 * CodeBuddy 签到 / 成长中心定时任务 CLI
 *
 * 供 Windows 计划任务（scripts/schedule.ps1）或外部调度器调用。
 * 之所以用独立脚本而非进程内定时器：
 * - PM2 集群（4 worker）下进程内定时会各跑一份；
 * - 服务停止/关机期间的错过无法补跑（计划任务的 -StartWhenAvailable 才能补）。
 *
 * 幂等：签到先查上游（performCheckin）、成长日常每个动作先查状态，
 * 重复执行只会多打几次只读查询，不会重复领取。
 *
 * 治理（5A，策略见 src/services/codebuddy/schedule-policy.js）：
 * - 确定性抖动：同任务同日同时段得到固定偏移，避免整点同时撞上游；
 * - 账号失败退避：连续失败指数退避，成功一次清零；
 * - 429 降频：任务级暂停一段时间，连续 429 暂停时长翻倍；
 * - 到期清理：每轮开头清掉陈旧状态，避免状态文件无限增长。
 *
 * 用法：
 *   node scripts/billing-task.mjs checkin            # 遍历国内站凭证补签
 *   node scripts/billing-task.mjs growth             # 跑一遍成长日常
 *   node scripts/billing-task.mjs growth --wait-arrival  # 到站时间很近时就等到站再领奖
 */

import '../src/load-env.js';
import {readFileSync, existsSync, readdirSync} from 'fs';
import {join} from 'path';
import {performCheckin, getSchedulePolicy, saveSchedulePolicy} from '../src/services/codebuddy/billing.js';
import {runGrowthDaily, queryTravelStatus, claimTravelReward, planArrivalWait} from '../src/services/codebuddy/growth.js';
import {CODEBUDDY_CREDS_DIR} from '../src/services/codebuddy/config.js';
import {
    ACCOUNT_POLICY_STALE_MS,
    checkAccountGate,
    checkTaskGate,
    clearTaskPause,
    isRateLimitError,
    jitterDelayMs,
    localTimeKeys,
    pruneExpired,
    recordAccountOutcome,
    recordTaskRateLimit
} from '../src/services/codebuddy/schedule-policy.js';
import {intEnv} from '../src/utils/env.js';
import logger from '../src/utils/logger.js';

/** 直接读凭证目录（不依赖 credentialStore 单例的加载状态），只取含 bearer_token 的凭证 */
function loadCredentials() {
    const dir = join(process.cwd(), CODEBUDDY_CREDS_DIR, 'credentials');
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
        .filter((f) => f.endsWith('.json'))
        .map((f) => {
            try {
                const data = JSON.parse(readFileSync(join(dir, f), 'utf8'));
                return data && typeof data === 'object' ? {...data, __file: f} : null;
            } catch {
                return null;
            }
        })
        .filter((c) => c && c.bearer_token);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 账号稳定键：优先 user_id，再退到文件名。抖动与退避都按它记账 */
function accountKeyOf(cred) {
    return String(cred.user_id || cred.__file || cred.user_info?.sub || 'unknown');
}

/**
 * 一轮定时任务的通用外壳
 * @param {'checkin'|'growth'} kind
 * @param {Function} runOne - (cred) => Promise<void|Object>
 * @param {{waitArrival?: boolean}} [opts]
 * @returns {Promise<number>} 失败账号数
 */
async function runTask(kind, runOne, opts = {}) {
    const creds = loadCredentials();
    if (creds.length === 0) {
        logger.warn('[billing-task] 没有可用凭证');
        return 0;
    }

    const now = Date.now();
    const policy = getSchedulePolicy();
    if (pruneExpired(policy, now, {staleMs: ACCOUNT_POLICY_STALE_MS})) {
        saveSchedulePolicy(policy);
    }

    const taskGate = checkTaskGate(policy, kind, now);
    if (!taskGate.allowed) {
        logger.info(
            `[billing-task] ${kind} 处于 429 降频窗口，跳过本次（剩余 ${Math.ceil(taskGate.waitMs / 1000)}s）`
        );
        return 0;
    }

    const {dateKey, hourKey} = localTimeKeys(now);
    const jitterMaxMs = intEnv('CODEBUDDY_SCHEDULE_JITTER_MS', {default: 5000, min: 0, max: 60000});
    let failed = 0;
    let sawRateLimit = false;
    let policyDirty = false;

    for (const cred of creds) {
        const userId = cred.user_id || 'unknown';
        const accountKey = accountKeyOf(cred);

        const gate = checkAccountGate(policy, kind, accountKey, Date.now());
        if (!gate.allowed) {
            logger.info(
                `[billing-task] ${kind} user=${userId} 处于失败退避窗口，跳过本次（剩余 ${Math.ceil(gate.waitMs / 1000)}s，连续失败 ${gate.fails} 次）`
            );
            continue;
        }

        const delay = jitterDelayMs({task: kind, scope: accountKey, dateKey, hourKey, maxMs: jitterMaxMs});
        if (delay > 0) {
            logger.debug(`[billing-task] ${kind} user=${userId} 抖动等待 ${delay}ms`);
            await sleep(delay);
        }

        let result = null;
        try {
            result = await runOne(cred, opts);
            const rec = recordAccountOutcome(policy, kind, accountKey, {ok: true, now: Date.now()});
            if (Object.keys(rec).length === 0) policyDirty = true;
        } catch (err) {
            // 非国内站会抛"仅支持国内站账号签到"——属正常跳过，不算失败
            if (/仅支持国内站/.test(err.message)) {
                recordAccountOutcome(policy, kind, accountKey, {ok: true, now: Date.now()});
                continue;
            }
            failed++;
            const rateLimited = isRateLimitError(err);
            if (rateLimited) {
                sawRateLimit = true;
                recordTaskRateLimit(policy, kind, Date.now());
                logger.warn(`[billing-task] ${kind} user=${userId} 被限流（429）: ${err.message}`);
            } else {
                recordAccountOutcome(policy, kind, accountKey, {
                    ok: false,
                    status: err.status,
                    error: err.message,
                    now: Date.now()
                });
                logger.warn(`[billing-task] ${kind} 失败 user=${userId}: ${err.message}`);
            }
            policyDirty = true;
        }

        if (result && result.skipped) continue;
        if (result) logger.info(`[billing-task] ${kind} user=${userId}: ${JSON.stringify(result)}`);
    }

    if (!sawRateLimit) clearTaskPause(policy, kind);
    saveSchedulePolicy(policy);

    return failed;
}

async function runCheckin() {
    return runTask('checkin', async (cred) => {
        const r = await performCheckin(cred);
        return {message: r.message};
    });
}

async function runGrowth({waitArrival}) {
    return runTask(
        'growth',
        async (cred) => {
            const userId = cred.user_id || 'unknown';
            const r = await runGrowthDaily(cred);
            if (r.skipped) return r;

            // 可选：到站时间很近时就地等到站再领奖
            if (waitArrival) {
                try {
                    const status = await queryTravelStatus(cred);
                    const plan = planArrivalWait(status);
                    if (plan.shouldWait) {
                        logger.info(`[billing-task] user=${userId} 等待 ${Math.round(plan.waitMs / 1000)}s 到站后领奖`);
                        await sleep(plan.waitMs);
                        const claim = await claimTravelReward(cred);
                        logger.info(`[billing-task] user=${userId} 到站领奖: ${JSON.stringify(claim)}`);
                        return {...r, arrivalClaim: claim};
                    }
                } catch (err) {
                    logger.warn(`[billing-task] user=${userId} 到站领奖失败: ${err.message}`);
                }
            }
            return r;
        },
        {waitArrival}
    );
}

async function main() {
    const args = process.argv.slice(2);
    const mode = args.find((a) => !a.startsWith('--'));
    const waitArrival = args.includes('--wait-arrival');

    if (mode !== 'checkin' && mode !== 'growth') {
        console.error('用法: node scripts/billing-task.mjs <checkin|growth> [--wait-arrival]');
        process.exit(2);
    }

    const failed = mode === 'checkin' ? await runCheckin() : await runGrowth({waitArrival});
    // 只设置退出码、不调用 process.exit()：logger 用 process.nextTick 异步输出，
    // 直接 exit 会丢弃尚未刷出的日志，导致计划任务出问题时完全无记录可查。
    // 设为非 0 表示"需关注"（有账号失败），便于计划任务/监控识别。
    process.exitCode = failed > 0 ? 1 : 0;
    // 给异步日志一个刷出机会（nextTick 在事件循环末尾执行，setImmediate 可确保其后）
    await new Promise((r) => setImmediate(r));
}

main().catch((err) => {
    console.error('任务执行异常:', err.message);
    process.exitCode = 1;
});
