#!/usr/bin/env node

/**
 * 应用入口
 * @module index
 */

import './load-env.js';
import {networkInterfaces} from 'os';
import readline from 'readline';
import {createServer} from './server.js';
import {isAuthenticated, refreshCopilotToken} from './services/copilot/auth.js';
import {copilotStore} from './services/copilot/copilot-store.js';
import {credentialStore} from './services/codebuddy/credential-store.js';
import {checkinOnStartup, queryCredits, getStartupCheckinConfig, recordScheduleRun, getBillableCredentials} from './services/codebuddy/billing.js';
import {runGrowthDaily, getGrowthCredentials} from './services/codebuddy/growth.js';
import {getModelPricing, pickCredentialPerRealm as pickRealmCredentials, realmKeyOf} from './services/codebuddy/api.js';
import {VENDOR_META, VENDOR_ORDER} from './services/codebuddy/config.js';
import {relayStore} from './services/relay/relay-store.js';
import {initGatewayAuth, isAdminAuthEnabled, isGatewayAuthEnabled} from './services/gateway/auth.js';
import {shutdown as shutdownCopilotWSPool} from './services/copilot/copilot-ws-pool.js';
import {shutdownWSPool as shutdownRelayWSPool} from './services/relay/api.js';
import {intEnv} from './utils/env.js';
import {formatTokenCount} from './utils/helpers.js';
import logger from './utils/logger.js';

// 配置
const PORT = intEnv('PORT', {default: 3088, min: 1, max: 65535});
const HOST = process.env.HOST || '0.0.0.0';
const AUTO_AUTH = false; // FE-based auth, no console auth

/**
 * 虚拟网卡的接口名特征。
 *
 * Windows 的枚举顺序不固定，Wi-Fi Direct / 移动热点这类虚拟适配器经常排在真实网卡前面，
 * 而它带的 192.168.137.1 是 ICS 内网段，只有连着本机热点的设备能通。取到它当接入地址就是错的。
 */
const VIRTUAL_IFACE_PATTERN = /virtual|vmware|virtualbox|hyper-v|vethernet|tap|loopback|wi-fi direct|wifi direct|bluetooth|蓝牙|tailscale|zerotier|wsl|docker|vpn|tun|ppp/i;

// 真实网卡的优先顺序：无线/有线优先，其余兜底
const PREFERRED_IFACE_PATTERN = /^(wlan|wi-?fi|无线|以太网|ethernet|eth\d|en\d)/i;

/**
 * 获取本机内网 IP 地址。
 *
 * 过滤虚拟网卡和链路本地地址后，按真实网卡优先排序取第一个。
 * 这样开机后无论网卡枚举顺序怎么变，拿到的都是同一块网卡的地址。
 */
function getLocalIp() {
    const candidates = [];
    for (const [name, interfaces] of Object.entries(networkInterfaces())) {
        for (const iface of interfaces || []) {
            if (iface.internal || iface.family !== 'IPv4') continue;
            // 169.254.x.x 是 DHCP 失败时的链路本地地址，连不通
            if (iface.address.startsWith('169.254.')) continue;
            // 192.168.137.x 是 Windows 移动热点/ICS 的固定段，属于虚拟网卡
            if (iface.address.startsWith('192.168.137.')) continue;
            if (VIRTUAL_IFACE_PATTERN.test(name)) continue;
            candidates.push({name, address: iface.address});
        }
    }
    if (!candidates.length) return null;
    const preferred = candidates.find(c => PREFERRED_IFACE_PATTERN.test(c.name));
    return (preferred || candidates[0]).address;
}

/**
 * 选择对外展示的主机名。
 *
 * 绑定到 loopback 时必须显示 127.0.0.1：此时内网 IP 并不在监听范围内，
 * 打印它等于给一个连不上的地址。
 *
 * 绑定 0.0.0.0 时默认仍然推荐 127.0.0.1 —— 本机客户端填 loopback 永远有效，
 * 不受 DHCP 租约、Wi-Fi 切换、网卡枚举顺序影响。内网 IP 只作为「其他设备」的备选单独展示。
 * 需要固定对外地址时（如 Tailscale），用 PUBLIC_HOST 显式指定。
 */
function getDisplayHost() {
    if (HOST === 'localhost' || HOST === '::1' || HOST.startsWith('127.')) return HOST;
    return process.env.PUBLIC_HOST || '127.0.0.1';
}

/**
 * 内网访问地址。绑定 loopback 时没有意义，返回 null。
 */
function getLanHost() {
    if (HOST === 'localhost' || HOST === '::1' || HOST.startsWith('127.')) return null;
    if (process.env.PUBLIC_HOST) return process.env.PUBLIC_HOST;
    return getLocalIp();
}

/**
 * 初始化 Copilot 服务
 */
function initializeCopilot() {
    if (isAuthenticated()) {
        (async () => {
            try {
                const proxyUrl = copilotStore.getProxyUrl();
                await refreshCopilotToken(proxyUrl, {
                    rejectUnauthorized: copilotStore.getRejectUnauthorized()
                });
            } catch (error) {
                logger.warn('Failed to refresh Copilot token:', error.message);
            }
        })();
    } else {
        logger.info('Copilot not authenticated');
        logger.info('  Please visit /copilotFE to authenticate with GitHub');
    }
}

/**
 * 跑一轮签到 + 成长日常
 *
 * 幂等由各环节自己保证：签到按 `checkinDate` 日粒度跳过、成长中心的每个写操作
 * 都先查上游状态再决定是否提交。所以重复调用是安全的，最多多打几次只读查询。
 *
 * @param {string} source - 触发来源，只用于日志与调度状态展示
 */
async function runDailyAutomation(source) {
    try {
        const results = await checkinOnStartup();
        try {
            recordScheduleRun(source, {startupCheckinCount: results.length});
        } catch {
            /* ignore */
        }
        if (results.length > 0) {
            logger.info(`[CodeBuddy] ${source} 签到完成：${results.length} 个账号`);
        }

        // 成长日常与签到共用同一开关
        if (!getStartupCheckinConfig()) {
            logger.info(`[CodeBuddy] ${source} 自动化已在面板中关闭，跳过成长日常`);
            return;
        }
        const creds = getGrowthCredentials();
        if (creds.length === 0) return;
        for (const cred of creds) {
            try {
                const r = await runGrowthDaily(cred);
                logger.info(`[CodeBuddy growth] ${source} 成长日常 user=${cred.user_id || 'unknown'}: ${JSON.stringify(r)}`);
            } catch (err) {
                logger.warn(`[CodeBuddy growth] ${source} 成长日常失败 user=${cred.user_id || 'unknown'}: ${err.message}`);
            }
        }
    } catch (err) {
        logger.warn(`[CodeBuddy] ${source} 自动化异常:`, err.message);
    }
}

/**
 * 初始化 CodeBuddy 服务
 *
 * 自动化任务的默认形态：**服务启动时跑一次**签到与成长日常，不注册任何系统计划任务。
 * 也不做进程内定时——正常用法是每天打开一次服务，启动即签到；签到本身按日期幂等，
 * 同一天多开几次也不会重复领奖。
 */
function initializeCodebuddy() {
    const hasCredentials = credentialStore.hasCredentials();
    if (hasCredentials) {
        const tm = credentialStore.getTokenManager();
        const info = tm.getCurrentCredentialInfo();

        // 启动时签到与成长日常（默认开启，面板可关闭），异步执行不阻塞服务启动
        runDailyAutomation('startup');
    } else {
        logger.info('No CodeBuddy credentials found');
        logger.info('  Please add credentials via the admin panel: /codebuddyFE');
    }
}

/**
 * 初始化 Relay 服务
 */
function initializeRelay() {
}

/**
 * 格式化倍率字符串，未定价显示为 "免费"
 */
function formatCredits(creditsValue) {
    if (creditsValue === null) return '无';
    if (creditsValue === 0) return '免费';
    return `x${creditsValue}`;
}

/**
 * 按站点挑一个代表账号（只读取号，不推进轮换计数）
 * 国内站与国际站的模型集合和倍率都不同，价格表必须分开查
 * @returns {Array<{realm: string, credential: Object}>}
 */
function pickCredentialPerRealm() {
    return pickRealmCredentials(credentialStore.getTokenManager().credentials);
}

/**
 * 打印实时模型价格表到控制台
 * 直接请求上游 /v3/config，不读缓存，确保展示最新计费倍率
 *
 * 国内站与国际站分开输出：两边的模型集合和倍率都不一样（同名模型价格可能不同），
 * 混在一张表里没法判断该按哪个算。
 */
async function printPriceTable() {
    const targets = pickCredentialPerRealm();
    if (targets.length === 0) {
        console.log('⚠ 没有可用的 CodeBuddy 凭证，无法查询价格。请先在 /codebuddyFE 添加凭证。');
        return;
    }

    console.log('\n正在拉取上游实时价格表...');

    const realmMeta = {
        cn: {label: '国内站', host: 'copilot.tencent.com'},
        intl: {label: '国际站', host: 'www.codebuddy.ai'}
    };

    for (const {realm, credential} of targets) {
        const meta = realmMeta[realm] || {label: realm, host: ''};
        try {
            const pricing = await getModelPricing(credential);
            if (!pricing || pricing.length === 0) {
                console.log(`\n⚠ ${meta.label}未获取到模型价格数据。`);
                continue;
            }

            // 按厂商分组后按倍率升序展示
            const byVendor = new Map();
            for (const m of pricing) {
                if (!byVendor.has(m.vendor)) byVendor.set(m.vendor, []);
                byVendor.get(m.vendor).push(m);
            }
            for (const list of byVendor.values()) {
                list.sort((a, b) => (a.creditsValue ?? Infinity) - (b.creditsValue ?? Infinity));
            }

            const cacheHint = pricing._fromCache ? '（上游拉取失败，显示最近一次结果）' : '';
            console.log(`\n========== CodeBuddy 实时模型价格表 · ${meta.label}${cacheHint} ==========`);
            console.log(`${meta.host} · 共 ${pricing.length} 个模型`);
            console.log('倍率 = 腾讯 credits 相对计价（x 越大烧钱越快），非人民币');
            console.log('');

            // 按 VENDOR_ORDER 固定顺序输出（面板用的是同一张表）
            for (const vendor of VENDOR_ORDER) {
                const list = byVendor.get(vendor);
                if (!list || list.length === 0) continue;
                console.log(`【${VENDOR_META[vendor]?.label || vendor}】`);
                for (const m of list) {
                    const credits = formatCredits(m.creditsValue);
                    const ctxIn = m.maxInputTokens ? `${(m.maxInputTokens / 10000).toFixed(1)}万` : '-';
                    const ctxOut = m.maxOutputTokens ? `${(m.maxOutputTokens / 10000).toFixed(1)}万` : '-';
                    console.log(
                        `  ${m.id.padEnd(24)} ${credits.padEnd(7)} 输入 ${ctxIn.padStart(7)}  输出 ${ctxOut.padStart(7)}`
                    );
                }
                console.log('');
            }
            console.log('=============================================');
        } catch (error) {
            console.log(`\n⚠ ${meta.label}查询价格失败: ${error.message}`);
        }
    }
    console.log('');
    console.log('提示：输入p/price/价格 可随时重新查询；输入h/help/帮助 查看指令；输入q/exit/退出 关闭服务。\n');
}

/**
 * 打印今日累计积分消耗量与当前积分余额
 * 今日消耗 = 本地 daily_usage 累计，按站点（cn/intl）分账
 * 余额 = 实时查询上游（含分页聚合），国内站与国际站分开列
 */
async function printBalance() {
    // 按站点聚合该站全部可计费账号：多账号下只看代表号会严重低估余额与消耗
    const credentials = getBillableCredentials();
    if (credentials.length === 0) {
        console.log('⚠ 没有可用的 CodeBuddy 凭证。请先在 /codebuddyFE 添加凭证。');
        return;
    }

    // 今日累计 token 与积分消耗量（本地统计，按站点拆分）
    const now = new Date();
    const monthKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    const dayKey = String(now.getDate()).padStart(2, '0');
    const daily = credentialStore.getDailyUsage(monthKey);
    const today = daily[dayKey] || {};
    const todayByRealm = today.by_realm || {};
    const realmLabel = {cn: '国内站', intl: '国际站', unknown: '未知站点'};

    const totalInput = today.input_tokens || 0;
    const totalOutput = today.output_tokens || 0;
    console.log('\n========== 积分余额与今日消耗 ==========');
    console.log(`今日累计消耗: ${formatTokenCount(totalInput + totalOutput)} tokens`);
    console.log(`今日 API 调用: ${today.api_calls || 0} 次`);
    for (const realm of ['cn', 'intl']) {
        const bucket = todayByRealm[realm];
        if (!bucket) continue;
        const bucketTokens = (bucket.input_tokens || 0) + (bucket.output_tokens || 0);
        console.log(
            `  ${realmLabel[realm]}: ${(bucket.credit || 0).toFixed(2)} credits / ${bucket.api_calls || 0} 次 / ${formatTokenCount(bucketTokens)} tokens`
        );
    }

    // 实时查询各站点余额：该站所有可计费账号逐号查询后求和
    // 两边的积分是两套独立的账，不能相加。
    const byRealm = new Map();
    for (const cred of credentials) {
        const realm = realmKeyOf(cred);
        if (!byRealm.has(realm)) byRealm.set(realm, []);
        byRealm.get(realm).push(cred);
    }
    console.log('\n正在查询上游实时积分余额...');
    for (const realm of ['cn', 'intl']) {
        const list = byRealm.get(realm) || [];
        if (list.length === 0) continue;
        const label = realmLabel[realm];
        const totals = {available: 0, used: 0, capacity: 0};
        let failed = 0;
        let soonest = null;
        const expiringAll = [];
        for (const cred of list) {
            try {
                const summary = await queryCredits(cred);
                totals.available += Number(summary.available) || 0;
                totals.used += Number(summary.used) || 0;
                totals.capacity += Number(summary.capacity) || 0;
                if (summary.soonestExpiry && (!soonest || summary.soonestExpiry.daysLeft < soonest.daysLeft)) {
                    soonest = summary.soonestExpiry;
                }
                if (Array.isArray(summary.expiringPackages)) expiringAll.push(...summary.expiringPackages);
            } catch (error) {
                failed++;
            }
        }
        console.log('');
        console.log(`【${label}】本月（${list.length} 个账号）`);
        if (failed === list.length) {
            console.log('  ⚠ 查询失败: 该站全部账号均无法查询上游余额');
            continue;
        }
        // 与面板主卡同口径：当前可用 = 所有未过期还有余额的积分包之和（不是本月新领那几包的剩余）
        console.log(`  当前可用: ${totals.available.toFixed(2)} credits`);
        console.log(`  本月已花: ${totals.used.toFixed(2)} credits`);
        console.log(`  本月领取: ${totals.capacity.toFixed(2)} credits`);
        if (failed > 0) console.log(`  ⚠ 另有 ${failed} 个账号查询失败，以上合计不含它们`);
        if (soonest) {
            const d = soonest.daysLeft;
            // 与面板同一套阈值：订阅型包按周期结束算，别把 8 年的订阅到期日打成 2999 天
            const when = d >= 365 ? '长期有效' : `${Math.floor(d)} 天后`;
            const kind = soonest.cycleBased ? '（本月额度清零）' : '';
            console.log(`  最近作废: ${when}${kind}（那一包还剩 ${Number(soonest.remain || 0).toFixed(2)}）`);
        }
        // 21A 临期提醒：把 72 小时内会作废的积分包逐条列出，避免只看最早一个而漏掉后面几批
        if (expiringAll.length > 0) {
            const total = expiringAll.reduce((s, p) => s + Number(p.remain || 0), 0);
            console.log(`  ⚠ 临期提醒: ${expiringAll.length} 个积分包将在 72 小时内作废，共 ${total.toFixed(2)} 积分，请尽快使用`);
            for (const p of expiringAll) {
                const hrs = Number(p.hoursLeft || 0);
                const left = hrs < 1 ? '不到 1 小时' : hrs < 48 ? `${Math.ceil(hrs)} 小时` : `${Math.floor(hrs / 24)} 天`;
                const suffix = p.cycleBased ? '（本月额度清零）' : '后作废';
                console.log(`    - ${p.name || '积分包'}: 剩 ${Number(p.remain || 0).toFixed(2)} 积分，约 ${left}${suffix}`);
            }
        }
    }
    console.log('=========================================\n');
}

/**
 * 打印交互指令帮助
 */
function printHelp() {
    console.log('\n========== 控制台指令 ==========');
    console.log('  p/price/价格    查询上游实时模型价格表（国内站/国际站分开列）');
    console.log('  b/balance/余额  查看今日积分消耗与当前余额（按站点分列）');
    console.log('  h/help/帮助     显示本帮助');
    console.log('  q/exit/退出     关闭代理服务');
    console.log('================================\n');
}

/**
 * 启动控制台交互（在代理窗口内输入指令）
 */
function startConsoleREPL() {
    const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout,
        terminal: true
    });

    rl.setPrompt('');
    rl.on('line', (line) => {
        const cmd = (line || '').trim().toLowerCase();
        if (!cmd) return;

        if (['price', '价格', 'p', '价'].includes(cmd)) {
            printPriceTable();
        } else if (['balance', '余额', 'b', '积分'].includes(cmd)) {
            printBalance();
        } else if (['help', '帮助', 'h', '?', '指令'].includes(cmd)) {
            printHelp();
        } else if (['exit', '退出', 'q', 'quit'].includes(cmd)) {
            console.log('\n正在关闭服务...');
            process.emit('SIGINT');
        } else {
            console.log(`未知指令: ${line}，输入 help 查看可用指令。`);
        }
    });
}

// 初始化并启动服务
(async () => {
    try {
        // 初始化 Gateway 鉴权（必须最早执行，读取环境变量并生成 RSA 密钥对）
        initGatewayAuth();

        // 初始化 Copilot（后台异步，不阻塞）
        initializeCopilot();

        // 初始化 CodeBuddy
        initializeCodebuddy();

        // 初始化 Relay
        initializeRelay();

        // 创建并启动服务器
        const server = createServer();

        server.listen(PORT, HOST, () => {
            const host = getDisplayHost();
            const base = `http://${host}:${PORT}`;
            const lanHost = getLanHost();
            // 只打最关键的几行：能打开的面板、接入点、鉴权状态。
            // 完整的端点清单（含 WS）用 h 指令随时可查，不必在启动时刷屏。
            console.log();
            console.log(`  ▸ 管理面板   ${base}`);
            console.log(`  ▸ 接入地址   ${base}/codebuddy/anthropic   (Claude Code / DSH)`);
            console.log(`              ${base}/codebuddy/v1            (Codex / OpenAI 兼容)`);
            console.log('  ▸ 说明       以上是本机推荐地址，固定不变，填一次即可');
            if (lanHost && lanHost !== host) {
                const lanBase = `http://${lanHost}:${PORT}`;
                console.log(`  ▸ 局域网     ${lanBase}/codebuddy/anthropic   (其他设备用，可能随网络变化)`);
                console.log(`              ${lanBase}/codebuddy/v1`);
            }
            console.log(`  ▸ 鉴权       ${isAdminAuthEnabled() ? '面板需登录' : '面板免密（建议设 ADMIN_PASSWORD）'} · ${isGatewayAuthEnabled() ? '网关需 Key' : '网关无 Key'}`);
            console.log(`  ▸ 监听       ${HOST}:${PORT}${HOST === '127.0.0.1' || HOST === 'localhost' ? '（仅本机）' : '（局域网可访问）'}`);
            console.log();
            console.log('  输入 h 查看全部指令。');
            console.log();

            // 启动控制台交互（输入 price 查询实时价格表等）
            startConsoleREPL();
        });

        // 优雅关闭
        const shutdown = async (signal) => {
            console.log(`\n${signal} received, shutting down gracefully...`);
            try {
                // 关闭 WS 连接池
                shutdownCopilotWSPool();
                shutdownRelayWSPool();

                await Promise.all([
                    credentialStore.flushApiCallCounts(),
                    copilotStore.flushApiCallCounts(),
                    relayStore.flushApiCallCounts()
                ]);
            } catch (err) {
                console.error('Error flushing data during shutdown:', err.message);
            }
            server.close(() => {
                console.log('Server closed');
                process.exit(0);
            });
        };

        process.on('SIGTERM', () => shutdown('SIGTERM'));
        process.on('SIGINT', () => shutdown('SIGINT'));

        // 全局异常处理 — 防止进程因未捕获错误而静默崩溃
        process.on('uncaughtException', (err) => {
            console.error(`[${new Date().toISOString()}] UNCAUGHT EXCEPTION:`, err);
            logger.error('UNCAUGHT EXCEPTION:', err.message, err.stack);
            // 记录后优雅关闭，避免进程处于不确定状态
            shutdown('uncaughtException');
        });

        process.on('unhandledRejection', (reason, promise) => {
            console.error(`[${new Date().toISOString()}] UNHANDLED REJECTION:`, reason);
            logger.error('UNHANDLED REJECTION:', reason?.message || reason, reason?.stack);
            // 不立即退出，避免非致命的 Promise 拒绝导致服务中断
        });

    } catch (error) {
        console.error('Failed to start server:', error);
        process.exit(1);
    }
})();
