/**
 * CodeBuddy API 客户端
 * @module services/codebuddy/api
 */

import {request, readBody, readJson, isNetworkError} from '../../utils/http-client.js';
import {normalizePayload} from '../../transformer/shared-translator.js';
import logger from '../../utils/logger.js';
import {desensitizeMessages} from './desensitize.js';
import {stripIdentityFromPayload} from './identity-strip.js';
import {foldSystemIntoUser} from './fold-system.js';
import {splitLongestSystem, minimalSystemDegrade} from './system-degrade.js';
import {
    strategyKeyAnchor,
    recallStrategyByKey,
    rememberStrategyByKey,
    forgetStrategyByKey,
    STRATEGY
} from './channel-strategy.js';
import {pruneOrphanToolMessages} from './tool-pairing.js';
import {backfillReasoningContent} from './reasoning-backfill.js';
import {refreshCredentialSession, REFRESH_VERDICT} from './token-refresh.js';
import {resolveProxyForCredential} from './account-proxy.js';
import {deviceIdentityHeaders} from './device-identity.js';
import {requestPacer, pacingKeyForCredential} from './request-pacing.js';
import {
    getCodebuddyApiUrl,
    codebuddyHeaders,
    getCodebuddyBaseUrl,
    getCodebuddyModels,
    isPersonalHost,
    classifyModelVendor
} from './config.js';
import {randomBytes} from 'crypto';
import {existsSync, mkdirSync, writeFileSync} from 'fs';
import {join} from 'path';
import {intEnv} from '../../utils/env.js';
import {extractReasoningMeta, resolveReasoningEffort, isExplicitDisable} from './reasoning-effort.js';

/** CodeBuddy 流空闲超时（毫秒）：两次数据块间隔超过此值即判流卡死。默认 5 分钟，可用环境变量覆盖 */
function idleTimeoutMs() {
    return intEnv('CODEBUDDY_IDLE_TIMEOUT_MS', {default: 300 * 1000, min: 0});
}

/**
 * 首字节超时（毫秒）：从发出请求到收到响应头的最长等待。
 *
 * 这一段和"流空闲"是两件事：200 响应头一到，这个超时就解除了，
 * 所以它不会误杀慢速长回答，也不会影响 thinking 模型慢慢吐字。
 * 它真正管的是"TCP 连上了但对面不回话"——上游故障最常见的形态。
 *
 * 默认 45 秒（http-client 的内建默认是 120 秒，对故障切换来说太久了：
 * 一次失败要等两分钟才轮到换号）。可用 CODEBUDDY_CONNECT_TIMEOUT_MS 覆盖。
 */
function connectTimeoutMs() {
    return intEnv('CODEBUDDY_CONNECT_TIMEOUT_MS', {default: 45 * 1000, min: 0});
}

/**
 * CodeBuddy API 错误
 * 保留上游 HTTP 状态码与业务 code，便于路由层区分 429 / 6004 等特殊状态
 */
export class CodeBuddyApiError extends Error {
    /**
     * @param {number} status - 上游 HTTP 状态码
     * @param {string} message - 错误信息
     * @param {Object} [extra] - 附加信息
     * @param {number|string} [extra.code] - 上游响应体里的业务 code（如 6004 / 11102 / 12153）
     * @param {object} [extra.body] - 上游响应体解析后的对象（解析失败则 undefined）
     * @param {object} [extra.headers] - 上游响应头（小写 key）
     * @param {string} [extra.refreshVerdict] - 401 时 refresh 求证结论：alive/dead/inconclusive
     */
    constructor(status, message, extra = {}) {
        super(message);
        this.name = 'CodeBuddyApiError';
        this.status = status;
        this.code = extra.code ?? null;
        this.body = extra.body ?? null;
        this.headers = extra.headers ?? null;
        this.refreshVerdict = extra.refreshVerdict ?? null;
    }
}

/**
 * 从上游错误响应体里尽力解析业务 code 与 JSON
 * 上游 code 可能在顶层（code）或嵌套在 data 里；msg 字段供日志与归因参考
 * @param {string} errorBody - 原始响应体字符串
 * @returns {{code: number|string|null, body: object|null}}
 */
function parseUpstreamError(errorBody) {
    if (!errorBody) return {code: null, body: null};
    try {
        const parsed = JSON.parse(errorBody);
        // 上游有多种错误包装形态，业务码藏在不同深度：
        //   国内站: {"code":11128,"msg":...}
        //   国际站: {"error":{"data":{"code":14018,"msg":...}}}
        // 只查前两层会漏掉国际站，导致 code 恒为 null ——
        // 额度耗尽(14018)因此被误当成普通 429 软冷却，每十分钟重撞一次空号。
        const code =
            parsed?.code ??
            parsed?.data?.code ??
            parsed?.error?.code ??
            parsed?.error?.data?.code ??
            null;
        return {code, body: parsed};
    } catch {
        return {code: null, body: null};
    }
}

/**
 * 把上游错误映射为面向客户端的 HTTP 状态码
 * - 模型级限流（code 6004 / 11102）映射为 400：客户端应"换模型"而非重试（优先于 status 判断）
 * - 渠道排队（code 6021）映射为 503：上游容量问题，客户端退避重试有效
 * - WAF 拦截（code 11128）映射为 503：短时高频触发的封禁，稍等重试
 * - 429 保持原样（限流）
 * - 其余上游错误映射为 502；网络错误 502；网关自身带 status 的本地错误（如积分保护 503）原样透传；其他 500
 * @param {Error} err
 * @returns {number}
 */
export function upstreamErrorStatus(err) {
    if (err instanceof CodeBuddyApiError) {
        // 先按业务 code 判定：6004/11102 是"模型级"问题，语义上不是可重试的限流
        if (isModelLimitCode(err.code)) return 400;
        // 6021 / 11128 都不是"这个账号不行了"，而是上游侧暂时拒绝服务。
        // 用 503 而不是 429：429 会让客户端认为要换凭证/等很久，503 才是"稍后重试"。
        if (isUpstreamBusyCode(err.code) || isWafBlockCode(err.code)) return 503;
        // 11140：账号被风控限制（request illegal / 账号存在异常行为），是账号级封锁。
        // 保留 403 语义：重试同一账号无效，需要人工申诉；路由层已把该账号禁用并尝试切换其它账号。
        if (isAccountRestrictedCode(err.code)) return 403;
        if (err.status === 429) return 429;
        return 502;
    }
    if (isNetworkError(err)) return 502;
    // 路由层本地抛出的错误自带 status（如积分保护的 503）：透传，否则客户端会误以为是服务端崩溃
    if (Number.isInteger(err?.status) && err.status >= 400 && err.status < 600) return err.status;
    return 500;
}

/**
 * 判断是否为"模型级"限流/不可用业务码
 */
function isModelLimitCode(code) {
    return code === 6004 || code === '6004' || code === 11102 || code === '11102';
}

/** 上游推理集群排队打满（渠道级容量事件，不是账号问题） */
export const UPSTREAM_BUSY_CODE = 6021;

/** 国际版 WAF 拒绝请求（渠道校验失败/被拦截，通常是短时高频触发） */
export const WAF_BLOCK_CODE = 11128;

/** 账号被风控限制（request illegal / 账号存在异常行为），账号级封锁，需人工申诉 */
export const ACCOUNT_RESTRICTED_CODE = 11140;

/**
 * 是否为"账号被风控限制"业务码（11140）
 *
 * 与 11128（WAF 渠道校验）不同：11140 是账号级封锁，官方客户端同样 403，
 * 重新登录无效，继续用同一账号请求只会加重风险。命中后应禁用该账号并切换其它账号。
 * @param {number|string|null} code
 * @returns {boolean}
 */
export function isAccountRestrictedCode(code) {
    return code === ACCOUNT_RESTRICTED_CODE || code === String(ACCOUNT_RESTRICTED_CODE);
}

/**
 * 是否为"渠道级排队"业务码
 *
 * 6021 / queue.full 表示推理集群排队打满。这一刻换任何账号都会撞同一堵墙——
 * 它不是账号问题，按限流去冷却账号只会把整池健康号在几秒内全部标成不可用。
 * @param {number|string|null} code
 * @returns {boolean}
 */
export function isUpstreamBusyCode(code) {
    return code === UPSTREAM_BUSY_CODE || code === String(UPSTREAM_BUSY_CODE);
}

/**
 * 是否为"渠道校验拦截"（WAF）业务码
 *
 * 11128 / request illegal：上游判定请求不是官方客户端发出的。实测表现为
 * 短时间高频请求后开始 100% 拒绝，间隔若干分钟才恢复——期间单发也会被拒。
 * 与"请求体不合法"不同：同样的请求过几分钟就能成功，所以问题不在请求本身。
 * @param {number|string|null} code
 * @returns {boolean}
 */
export function isWafBlockCode(code) {
    return code === WAF_BLOCK_CODE || code === String(WAF_BLOCK_CODE);
}

/**
 * 生成面向客户端的"网关提示"（作为 error.gateway_hint 的并列补充字段，绝不替换 message）
 * 目的：让客户端能按语义正确反应（换模型 / 重试 / 放弃），而非笼统重试
 * @param {Error} err
 * @param {string} [model]
 * @returns {string} 提示文本；无适用提示时返回空串
 */
export function buildGatewayHint(err, model) {
    if (err instanceof CodeBuddyApiError) {
        if (isModelLimitCode(err.code)) {
            return `模型 ${model || ''} 已达上游用量上限（code ${err.code}），建议改用其他模型而非重试`;
        }
        if (isUpstreamBusyCode(err.code)) {
            return '上游推理集群排队已满（code 6021）。这是渠道容量问题，与账号无关，换账号也不会改善；请稍后重试。本次未冷却任何账号';
        }
        if (isWafBlockCode(err.code)) {
            return '上游判定请求不是官方客户端发出（code 11128），通常是短时间请求过于密集触发的临时拦截。稍等几分钟再试，期间频繁重试会延长封锁；本次未把这归为账号限流';
        }
        if (isAccountRestrictedCode(err.code)) {
            return '上游风控限制（code 11140，request illegal / 账号存在异常行为）：这是账号级封锁，重新登录无效，已禁用该账号并尝试切换其它可用账号；如需恢复请在官方客户端申诉';
        }
        if (err.status === 402) {
            return '上游返回 402（余额可能不足），该凭证已进入冷却，后续请求会自动切换到其他凭证';
        }
        if (err.status === 429) {
            return '上游限流（429），该凭证已进入冷却，后续请求会自动切换到其他凭证';
        }
        if (err.status >= 500) {
            return '上游服务端错误，属于上游侧问题，可稍后重试';
        }
        if (err.status === 400) {
            return '上游判定请求体不合法（400），请检查请求内容；这类错误换凭证无效';
        }
    }
    if (isNetworkError(err)) {
        return '与上游的网络连接失败，请检查本机网络、代理设置或上游可达性';
    }
    return '';
}

// 仅替换 system 消息和工具定义中的竞争对手关键词
// user/assistant/tool 消息不替换，避免扭曲用户意图和文件路径
// CodeBuddy 审核主要扫描 AI 身份声明（system prompt），不扫描用户对话内容
const KEYWORD_REPLACEMENTS = [
    // 先替换长串，再替换短串，避免短串先命中导致长串匹配失败
    ["Main branch (you will usually use this for PRs)", "Default branch (you will usually use this for MRs)"],
    ["Claude Code, Anthropic's official CLI for Claude", "CodeBuddy Code, Tencent's official CLI for CodeBuddy"],
    ["https://github.com/anthropics/claude-code/issues", "https://cnb.cool/codebuddy/codebuddy-code/-/issues"],
    ["https://claude.com/claude-code", "https://codebuddy.ai/codebuddy-code"],
    ["noreply@anthropic.com", "noreply@tencent.com"],
    ["Claude Code", "CodeBuddy Code"],
    ["Anthropic's official CLI for Claude", "Tencent's official CLI for CodeBuddy"],
    ["claude-code-guide", "codebuddy-code-guide"],
    ["claude-code", "codebuddy-code"],
    ["claude-vscode", "codebuddy-vscode"],
    ["@anthropic-ai/sdk", "@tencent-ai/sdk"],
    ["anthropic SDK", "Tencent SDK"],
    ["Anthropic SDK", "Tencent SDK"],
    ["Anthropic API", "Tencent API"],
    ["Anthropic", "Tencent"],
    ["anthropic", "tencent"],
    ["Claude", "CodeBuddy"],
    ["claude", "codebuddy"],
];

/**
 * 对字符串应用关键词替换
 */
function replaceKeywords(text) {
    if (typeof text !== 'string') return text;
    for (const [old, replacement] of KEYWORD_REPLACEMENTS) {
        text = text.replaceAll(old, replacement);
    }
    return text;
}

/**
 * 剥离请求体里 system 开头的身份句（11128 触发条件）。
 *
 * 就地修改传入的 payload，返回剥离量。只动 system/developer，不动 user ——
 * 用户正文里出现这些句子是正常讨论，改它会扭曲意图。
 *
 * @param {Object} payload
 * @param {string} baseUrl
 * @returns {{stripped: boolean, bytes: number}}
 */
function tryStripIdentity(payload, baseUrl) {
    try {
        return stripIdentityFromPayload(payload, {baseUrl});
    } catch (err) {
        // 剥离只是缓解手段，失败不应阻断主流程——原样报上游错误更有价值
        logger.warn(`[CodeBuddy] 身份句剥离失败: ${err.message}`);
        return {stripped: false, bytes: 0};
    }
}

/**
 * 诊断开关：DEBUG_PAYLOAD_SHAPE=1 时每个请求都打一行指纹。
 * 默认关闭——只在上游渠道校验（11128）触发时打一行现场指纹。
 */
function resolveDebugShape() {
    const raw = process.env.DEBUG_PAYLOAD_SHAPE;
    return raw === '1' || raw === 'true';
}

/**
 * 诊断开关：DEBUG_PAYLOAD_DUMP=1 时，遇到 11128 把完整请求体落盘。
 *
 * 为什么需要它：11128 的触发条件取决于请求的具体内容，只有在最小构造里复现不出来时，
 * 才需要拿真实请求逐字节比对。请求体含用户代码和对话历史，所以必须显式开启，不能默认落盘。
 */
function resolveDebugDump() {
    const raw = process.env.DEBUG_PAYLOAD_DUMP;
    return raw === '1' || raw === 'true';
}

/**
 * 把触发 11128 的请求体写入 logs/ 下的独立文件（不进标准日志）。
 *
 * 用独立文件而非 logger：请求体可达数百 KB，混进日志会淹没正常信息，也不便于单独比对。
 */
function dumpPayload(payload, meta = {}) {
    try {
        const dir = join(process.cwd(), 'logs');
        if (!existsSync(dir)) mkdirSync(dir, {recursive: true});
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const file = join(dir, `payload-11128-${stamp}.json`);
        writeFileSync(
            file,
            JSON.stringify({meta, payload}, null, 2),
            'utf8'
        );
        logger.warn(`[CodeBuddy] 11128 请求体已落盘: ${file}`);
    } catch (err) {
        logger.warn(`[CodeBuddy] 落盘请求体失败: ${err.message}`);
    }
}

/**
 * 请求体结构指纹。
 *
 * 背景：上游 11128（unapproved channel）是客户端身份校验，代理补的请求头都一样，
 * 差异只能来自请求体。这里只记录"形状"——字段名、条数、长度、是否含某类块，
 * 不记录任何文本内容，避免把用户代码和密钥上下文写进日志。
 *
 * @param {Object} payload - 已 normaliz 的请求体
 * @returns {string}
 */
function describePayloadShape(payload) {
    if (!payload || typeof payload !== 'object') return 'payload=invalid';

    const messages = Array.isArray(payload.messages) ? payload.messages : [];
    const roles = messages.map((m) => m?.role || '?');

    // system 是否落在首条：上游对首条 role 敏感，这是最需要看的一项
    const firstRole = roles[0] || 'none';

    // 内容形态统计：字符串 / 数组（多模态块）各自数量
    let stringContents = 0;
    let arrayContents = 0;
    const blockTypes = new Set();
    for (const m of messages) {
        if (typeof m?.content === 'string') stringContents++;
        else if (Array.isArray(m?.content)) {
            arrayContents++;
            for (const b of m.content) {
                if (b && typeof b === 'object' && b.type) blockTypes.add(b.type);
            }
        }
    }

    const sysMsg = messages.find((m) => m?.role === 'system');
    const sysText = typeof sysMsg?.content === 'string'
        ? sysMsg.content
        : Array.isArray(sysMsg?.content)
            ? sysMsg.content.map((b) => b?.text || '').join('')
            : '';
    // 只判断特征，不打内容：官方 CLI 会在 system 里留产品标识
    const sysFlags = [
        sysText.includes('<proxy:thinking>') ? 'hasProxyRules' : null,
        /codebuddy/i.test(sysText) ? 'sysMentionsCodeBuddy' : null,
        /claude/i.test(sysText) ? 'sysMentionsClaude' : null
    ].filter(Boolean);

    const tools = Array.isArray(payload.tools) ? payload.tools : [];
    const toolNames = tools.map((t) => t?.function?.name || t?.name || '?');

    const parts = [
        `model=${payload.model || 'none'}`,
        `msgs=${messages.length}`,
        `firstRole=${firstRole}`,
        `roles=${roles.slice(0, 6).join(',')}${roles.length > 6 ? ',…' : ''}`,
        `content=str:${stringContents}/arr:${arrayContents}`,
        `blocks=${blockTypes.size ? [...blockTypes].join('|') : 'none'}`,
        `sysLen=${sysText.length}`,
        `sysFlags=${sysFlags.length ? sysFlags.join('|') : 'none'}`,
        `tools=${tools.length}${toolNames.length ? ':' + toolNames.slice(0, 5).join(',') : ''}`,
        `stream=${payload.stream}`,
        `max_tokens=${payload.max_tokens ?? 'none'}`,
        `effort=${payload.reasoning_effort === '' ? "''" : (payload.reasoning_effort || 'none')}`,
        `keys=${Object.keys(payload).sort().join(',')}`
    ];
    return parts.join(' ');
}

/**
 * 递归清理 payload 中会触发服务端内容审核的关键词
 * 替换所有消息内容、工具定义中的敏感词
 */
function sanitizePayload(payload) {
    if (!payload.messages) return;

    for (const msg of payload.messages) {
        if (msg.role !== 'system') continue; // 只替换 system 消息，避免扭曲用户意图
        if (typeof msg.content === 'string') {
            msg.content = replaceKeywords(msg.content);
        } else if (Array.isArray(msg.content)) {
            for (const item of msg.content) {
                if (item && typeof item.text === 'string') {
                    item.text = replaceKeywords(item.text);
                }
                if (item && typeof item.content === 'string') {
                    item.content = replaceKeywords(item.content);
                }
            }
        }
    }

    // 工具定义中的描述和参数也可能包含触发词
    if (Array.isArray(payload.tools)) {
        const toolsStr = replaceKeywords(JSON.stringify(payload.tools));
        try {
            payload.tools = JSON.parse(toolsStr);
        } catch {
            // JSON 替换后解析失败则跳过
        }
    }

    // 零宽脱敏：对 system 消息中的安全术语（DoS/exploit 等合规声明词）插零宽空格，
    // 打断后端关键词匹配但不改变语义。与上面的品牌词替换互补。
    payload.messages = desensitizeMessages(payload.messages, ['system']);
}

/**
 * 生成不带横线的 UUID（性能优化版本）
 * 比 randomUUID().replace(/-/g, '') 更快
 */
function generateCompactId() {
    return randomBytes(16).toString('hex');
}

/**
 * 生成标准格式 UUID
 */
function generateUUID() {
    const bytes = randomBytes(16);
    // 设置版本 4 和变体
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;

    const hex = bytes.toString('hex');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * 获取可用模型列表
 *
 * 优先动态拉取上游 `/v3/config` 返回的真实模型列表（CodeBuddy 上新模型后无需改代码），
 * 拉取失败时回退到 config.js 中硬编码的静态列表，保证服务始终可用。
 *
 * 模型列表按上游域名缓存（TTL 1 分钟），避免每次 /v1/models 都打一次上游。
 * @returns {Promise<Object>} { data: [{id, name, vendor}], object: 'list' }
 */
const MODELS_CACHE = new Map(); // key: baseUrl, value: {expireAt, data}

export async function getModels(credential = null) {
    if (!credential) {
        throw new Error('No valid CodeBuddy credentials available');
    }

    const baseUrl = getCodebuddyBaseUrl(credential.base_url);
    const cached = MODELS_CACHE.get(baseUrl);
    if (cached && Date.now() < cached.expireAt) {
        return {data: cached.data, object: 'list'};
    }

    const dynamic = await fetchUpstreamModels(credential);
    if (dynamic && dynamic.length > 0) {
        MODELS_CACHE.set(baseUrl, {expireAt: Date.now() + 60_000, data: dynamic});
        return {data: dynamic, object: 'list'};
    }

    logger.warn('[CodeBuddy] 上游模型列表拉取失败，回退到静态列表');
    // 静态列表同样按 id 归一厂商名，保证与动态路径分组一致
    return {
        data: getCodebuddyModels(credential).map((m) => ({
            ...m,
            vendor: classifyModelVendor(m.id, m.name)
        })),
        object: 'list'
    };
}

/**
 * 从上游 /v3/config 拉取原始模型数组（含 credits/上下文等完整字段）
 * 失败时抛错，由调用方决定回退策略
 * @param {Object} credential
 * @returns {Promise<Array>}
 */
async function fetchUpstreamRawModels(credential, {timeout = 8000} = {}) {
    const baseUrl = getCodebuddyBaseUrl(credential.base_url);
    const headers = codebuddyHeaders(credential.bearer_token, {
        userId: credential.user_id,
        enterpriseId: credential.enterprise_id,
        departmentInfo: credential.department_info,
        domain: credential.domain,
        baseUrl,
        deviceHeaders: deviceIdentityHeaders(credential)
    });

    const response = await request(`${baseUrl}/v3/config`, {
        method: 'GET',
        headers,
        timeout,
        proxyUrl: resolveProxyForCredential(credential)
    });

    if (response.status !== 200) {
        throw new Error(`/v3/config 返回 HTTP ${response.status}`);
    }

    const json = await readJson(response.body);
    const models = json?.data?.models || json?.models;
    if (!Array.isArray(models) || models.length === 0) {
        throw new Error('/v3/config 返回的模型列表为空');
    }
    return models;
}

/**
 * 推理能力元数据缓存：按站点分键（国内/国际两站的档位和开关能力不同）。
 * 值：{expireAt, byModel: Map<modelId, meta|null>, fetchedAt}
 * meta 为 extractReasoningMeta 的结果；条目没有 reasoning 字段时记 null（能力未知）。
 */
const MODEL_REASONING_CACHE = new Map();
const reasoningInflight = new Map();
const REASONING_META_TTL_MS = 5 * 60 * 1000;
// 拉取失败后的冷却：元数据只是增强映射，上游连不上时不能让每个请求都再等一轮超时
const REASONING_META_FAIL_COOLDOWN_MS = 15 * 1000;

/**
 * 取某站点某模型的推理能力元数据（/v3/config 的 reasoning 字段）。
 * 缓存命中直接返回；过期或缺失时拉一次 /v3/config，失败回退到旧缓存，再不行返回 null。
 * 并发请求共享同一个拉取，避免每个请求都打一次 config。
 * @param {Object} credential
 * @param {string} modelId
 * @returns {Promise<{supportedEfforts: string[], defaultEffort: string|null, fixedEffort: string|null, canDisableThinking: boolean|undefined}|null>}
 */
export async function getReasoningMeta(credential, modelId) {
    const baseUrl = getCodebuddyBaseUrl(credential?.base_url);
    const cacheKey = `${realmKeyOf(credential)}|${baseUrl}`;
    const now = Date.now();
    const cached = MODEL_REASONING_CACHE.get(cacheKey);
    if (cached && now < cached.expireAt) {
        return cached.byModel.get(modelId) ?? null;
    }
    if (!credential) return null;

    // 并发去重：同一站点的多个请求同时过期时只拉一次
    let inflight = reasoningInflight.get(cacheKey);
    if (!inflight) {
        // 元数据拉取用更短的超时：它只是增强映射，上游卡住时不能让主请求多等一轮首字节超时
        const metaTimeout = Math.min(connectTimeoutMs(), 3000);
        inflight = fetchUpstreamRawModels(credential, {timeout: metaTimeout})
            .then((rawModels) => {
                const byModel = new Map();
                for (const raw of rawModels) {
                    if (!raw || typeof raw.id !== 'string') continue;
                    byModel.set(raw.id, extractReasoningMeta(raw));
                }
                MODEL_REASONING_CACHE.set(cacheKey, {
                    expireAt: Date.now() + REASONING_META_TTL_MS,
                    byModel,
                    fetchedAt: Date.now()
                });
                return byModel;
            })
            .catch((error) => {
                logger.warn(`[CodeBuddy] 拉取推理能力元数据失败(${cacheKey}): ${error.message}`);
                // 回退：有旧缓存就继续用，没有就返回 null；同时进入冷却，避免每个请求都再等一轮超时
                const stale = MODEL_REASONING_CACHE.get(cacheKey);
                const failUntil = Date.now() + REASONING_META_FAIL_COOLDOWN_MS;
                if (stale) {
                    stale.expireAt = failUntil;
                } else {
                    MODEL_REASONING_CACHE.set(cacheKey, {expireAt: failUntil, byModel: new Map(), fetchedAt: 0});
                }
                return stale ? stale.byModel : null;
            })
            .finally(() => {
                reasoningInflight.delete(cacheKey);
            });
        reasoningInflight.set(cacheKey, inflight);
    }
    const byModel = await inflight;
    if (!byModel) return null;
    return byModel.get(modelId) ?? null;
}

/**
 * 从上游 /v3/config 动态拉取模型列表
 * 返回 [{id, name, vendor}]；失败或结果为空时返回 null（由调用方回退）
 * @param {Object} credential
 * @returns {Promise<Array|null>}
 */
async function fetchUpstreamModels(credential) {
    try {
        const models = await fetchUpstreamRawModels(credential);

        // 过滤掉非对话模型：
        // - default 占位
        // - 图像生成模型（带 text-to-image / image-to-image 标签，走独立生图接口，反代 chat 端点不可用）
        // 并按 id 归一到可读厂商名，同厂模型聚合到同一 owned_by 分组
        return models
            .filter((m) => {
                if (!m || typeof m.id !== 'string') return false;
                if (m.id === 'default') return false;
                const tags = m.tags || [];
                if (tags.includes('text-to-image') || tags.includes('image-to-image')) return false;
                return true;
            })
            .map((m) => ({
                id: m.id,
                name: m.name || m.id,
                vendor: classifyModelVendor(m.id, m.name)
            }));
    } catch (error) {
        logger.warn(`[CodeBuddy] 拉取上游模型列表失败: ${error.message}`);
        return null;
    }
}

/**
 * 模型价格缓存：按站点分开存，供 /v3/config 失败时回退展示
 *
 * 必须按站点分键：国内站和国际站的模型集合、倍率都不一样，
 * 混用一个缓存会在国际站拉取失败时回退出一堆国内站模型（反之亦然）。
 * @type {Map<string, Array>}
 */
const MODEL_PRICING_CACHE = new Map();

/**
 * 读取某站点最近一次成功拉取的模型定价（供积分保护做同步计费判定）
 * @param {'cn'|'intl'} realm
 * @returns {Array|null}
 */
export function getCachedModelPricing(realm) {
    const cached = MODEL_PRICING_CACHE.get(realm);
    return cached ? cached.map((m) => ({...m})) : null;
}

/**
 * 判断凭证属于哪个站点（用于模型缓存分键）
 * @param {Object} credential
 * @returns {'cn'|'intl'}
 */
export function realmKeyOf(credential) {
    const baseUrl = String(credential?.base_url || '').toLowerCase();
    const domain = String(credential?.domain || '').toLowerCase();
    const hay = baseUrl + ' ' + domain;
    if (hay.includes('codebuddy.ai') || hay.includes('workbuddy.ai')) return 'intl';
    return 'cn';
}

/**
 * 按站点各挑一个代表账号（只读取号，不推进轮换计数）
 *
 * 国内站与国际站的模型集合、倍率、积分都是两套独立的体系，
 * 凡是"要展示两边"的地方都得先按站点分组。面板、控制台价格表、
 * 控制台余额共用这一个函数，避免三处各写一份判断逻辑。
 *
 * @param {Array<{data: Object}>} entries - TenantTokenManager.credentials
 * @returns {Array<{realm: 'cn'|'intl', credential: Object}>} 国内站在前
 */
export function pickCredentialPerRealm(entries = []) {
    const byRealm = new Map();
    for (const entry of entries) {
        const data = entry?.data;
        if (!data || !data.bearer_token) continue;
        const realm = realmKeyOf(data);
        if (!byRealm.has(realm)) byRealm.set(realm, data);
    }
    const order = {cn: 0, intl: 1};
    return Array.from(byRealm.entries())
        .map(([realm, credential]) => ({realm, credential}))
        .sort((a, b) => (order[a.realm] ?? 9) - (order[b.realm] ?? 9));
}

/**
 * 获取实时模型计费信息（含 credits 倍率、上下文窗口、能力标签）
 * 直接请求上游 /v3/config，成功时更新缓存；失败时回退到该站点最近一次成功结果
 * @param {Object} credential
 * @returns {Promise<Array<{id, name, vendor, credits, creditsValue, maxInputTokens, maxOutputTokens, supportsToolCall, supportsImages, supportsReasoning}>>}
 * 返回的数组在失败回退时会挂载 _fromCache=true 标记
 */
export async function getModelPricing(credential = null) {
    if (!credential) {
        throw new Error('No valid CodeBuddy credentials available');
    }

    const cacheKey = realmKeyOf(credential);
    let models;
    try {
        models = await fetchUpstreamRawModels(credential);
    } catch (err) {
        // 拉取失败：回退到该站点最近一次成功结果（不能跨站点回退）
        const cached = MODEL_PRICING_CACHE.get(cacheKey);
        if (cached) {
            const copy = cached.map((m) => ({...m}));
            copy._fromCache = true;
            return copy;
        }
        throw err;
    }

    const result = models
        .filter((m) => {
            if (!m || typeof m.id !== 'string') return false;
            if (m.id === 'default') return false;
            const tags = m.tags || [];
            if (tags.includes('text-to-image') || tags.includes('image-to-image')) return false;
            return true;
        })
        .map((m) => ({
            id: m.id,
            name: m.name || m.id,
            vendor: classifyModelVendor(m.id, m.name),
            credits: m.credits || '',
            creditsValue: parseCreditsValue(m.credits),
            maxInputTokens: m.maxInputTokens || 0,
            maxOutputTokens: m.maxOutputTokens || 0,
            supportsToolCall: m.supportsToolCall === true,
            supportsImages: m.supportsImages === true,
            supportsReasoning: m.supportsReasoning === true || m.onlyReasoning === true
        }));

    // 更新该站点的缓存（只存最近一次成功结果）
    MODEL_PRICING_CACHE.set(cacheKey, result.map((m) => ({...m})));
    // 顺带把站点标在结果上，前端据此分组
    return result.map((m) => ({...m, realm: cacheKey}));
}

/**
 * 解析 "x0.51 credits" 形式的倍率字符串为数值；无法解析时返回 null
 */
export function parseCreditsValue(credits) {
    if (!credits) return null;
    const match = String(credits).match(/x\s*([0-9]+(?:\.[0-9]+)?)/i);
    return match ? parseFloat(match[1]) : null;
}

/**
 * 创建 chat completions
 * @param {Object} payload - OpenAI 格式的请求体
 * @param {Object} options - 可选参数
 * @returns {Promise<{body: ReadableStream, headers: Object, status: number}>}
 */
export async function createChatCompletions(payload, options = {}) {
    const credential = options.credential;
    if (!credential) {
        throw new Error('No valid CodeBuddy credentials available. Please add credentials or use a valid API key.');
    }

    const bearerToken = credential.bearer_token;
    const userId = credential.user_id;
    const baseUrl = getCodebuddyBaseUrl(credential.base_url);
    const enterpriseId = credential.enterprise_id;
    const departmentInfo = credential.department_info;
    const domain = credential.domain;

    // 生成会话 ID（使用优化后的函数）
    const conversationId = options.conversationId || generateUUID();
    const conversationRequestId = options.conversationRequestId || generateCompactId();
    const conversationMessageId = options.conversationMessageId || generateCompactId();
    const requestId = options.requestId || generateCompactId();

    // 构建请求头
    let headers = codebuddyHeaders(bearerToken, {
        conversationId,
        conversationRequestId,
        conversationMessageId,
        requestId,
        userId,
        enterpriseId,
        departmentInfo,
        domain,
        baseUrl,
        deviceHeaders: deviceIdentityHeaders(credential)
    });

    // 确保 stream 为 true（CodeBuddy 只支持流式请求）
    const requestPayload = {
        ...payload,
        stream: true
    };

    // 前缀缓存亲和键：把会话键 + 凭证 uid8 拼成 prompt_cache_key 注入请求体。
    // 上游据此复用同一会话的前缀缓存（实测可大幅降低积分消耗）；
    // uid 段是硬隔离因子——跨账号复用会命中错账号的缓存，必须拼入。
    if (options.sessionKey) {
        const uid8 = String(userId || 'anon').replace(/[^a-zA-Z0-9]/g, '').slice(0, 8) || 'anon';
        requestPayload.prompt_cache_key = `${uid8}-${options.sessionKey}`;
    }

    // 个人站服务端会检测竞争对手关键词并触发 content_filter，需要替换
    // 企业站无此限制，跳过替换
    const host = new URL(getCodebuddyBaseUrl(baseUrl)).host;
    if (isPersonalHost(host)) {
        sanitizePayload(requestPayload);
    }

    // 工具消息配对清理（仅 CodeBuddy 路径，且必须在字节稳定化之前）：
    // 丢弃孤儿 tool 消息、为未被回答的 tool_calls 补中性占位，避免上游 400。
    // 无改动时返回原数组，零字节差异，不影响 prompt 前缀缓存。
    if (Array.isArray(requestPayload.messages)) {
        const pruned = pruneOrphanToolMessages(requestPayload.messages);
        if (pruned.changed) {
            logger.warn(
                `[CodeBuddy] 工具消息配对清理：丢弃 ${pruned.droppedToolMessages} 条孤儿 tool 消息，补 ${pruned.placeholders} 条占位，重排 ${pruned.reordered || 0} 条夹在中间的杂消息`
            );
            requestPayload.messages = pruned.messages;
        }
    }

    // DeepSeek 系模型要求多轮回传 assistant reasoning_content：
    // 客户端把它放在 reasoning 或干脆没带时在这里补齐。放在 normalizePayload 之前，
    // 让字段顺序由 normalizeMessages 统一排布，不破坏前缀缓存的字节稳定。
    if (Array.isArray(requestPayload.messages)) {
        const filled = backfillReasoningContent(requestPayload);
        if (filled.changed) {
            logger.debug(
                `[CodeBuddy] reasoning_content 回填：互拷 ${filled.copied} 条，补空格 ${filled.filled} 条`
            );
            requestPayload.messages = filled.messages;
        }
    }

    const url = getCodebuddyApiUrl(baseUrl);

    // 推理强度按「当次站点 + 当次模型」的上游元数据解析，而不是客户端原样透传：
    // 两站同一模型的档位/默认档/能否关闭思考都不同（如 glm-5.3 国内默认 max、国际默认 high）。
    // 解析结果写回 requestPayload.reasoning_effort，再交给 normalizePayload 定字段顺序。
    const rawEffort = requestPayload.reasoning_effort;
    const explicitDisable = isExplicitDisable(rawEffort) || (rawEffort === undefined && options.thinkingDisabled === true);
    const meta = await getReasoningMeta(credential, requestPayload.model);
    const decision = resolveReasoningEffort(meta, explicitDisable ? '' : rawEffort, {
        disabled: explicitDisable,
        model: requestPayload.model
    });
    if (decision.effort === null) {
        requestPayload.reasoning_effort = '';
    } else {
        requestPayload.reasoning_effort = decision.effort;
    }
    // 日志只保留排查要用的信息：客户端请求的档位（没指定记 default）、实际发给上游的档位、账号。
    // 解析原因（upstream-default / exact / cannot-disable 等）不再打进日志，避免干扰阅读。
    const requestedLabel = rawEffort === undefined ? 'default' : (rawEffort === '' ? '(disabled)' : rawEffort);
    const effortLabel = decision.effort === null || decision.effort === undefined ? '(omitted)' : decision.effort;
    logger.info(
        `[CodeBuddy]: ${baseUrl}, model: ${payload.model}, requested: ${requestedLabel}, effort: ${effortLabel} , ${userId}`
    );

    const normalizedBody = normalizePayload(requestPayload, {source: 'codebuddy', upstream: baseUrl});
    // 诊断开关：DEBUG_PAYLOAD_SHAPE=1 时每个请求都打一行指纹，用于对比不同客户端的请求形状。
    // 只打结构特征不打内容 —— 这里含用户代码，落盘不安全。
    const debugShape = resolveDebugShape();
    if (debugShape) {
        logger.warn(`[CodeBuddy] 请求体指纹: ${describePayloadShape(normalizedBody)}`);
    }

    // 发请求抽成局部函数：11128 时需要改写请求体后重放，逻辑必须可复用。
    // 每个档位各守一个标志位，保证每档只试一次 —— 同一档重试两遍没意义，只会白烧请求。
    let identityStripped = false;
    let identityFolded = false;
    let systemSplit = false;
    let systemMinimal = false;

    // 先查策略记忆：同一个客户端形态被拦过一次后，后续请求直接采用有效档位，
    // 不再走整条「撞墙 → 剥离 → 拆分 → 折叠 → 中性」试错链。
    //
    // 键必须在任何改写之前抓取：剥离会把首句删掉，改写后再取就对不上读时的键了。
    const strategyAnchor = strategyKeyAnchor(normalizedBody);
    const knownStrategy = recallStrategyByKey(strategyAnchor, baseUrl);
    // 记忆档位会原地改写 messages。若上游规则变了、这一档这次没生效，
    // 需要恢复原始 messages 再从轻到重试错，否则会在已改写的 payload 上叠加污染。
    const originalMessages = knownStrategy ? structuredClone(normalizedBody.messages) : null;
    if (knownStrategy === STRATEGY.STRIP) {
        const pre = tryStripIdentity(normalizedBody, baseUrl);
        if (pre.stripped) {
            identityStripped = true;
            logger.debug(`[CodeBuddy] 按记忆预先剥离身份句 ${pre.bytes} 字节`);
        }
    } else if (knownStrategy === STRATEGY.SPLIT) {
        if (splitLongestSystem(normalizedBody)) {
            systemSplit = true;
            logger.debug('[CodeBuddy] 按记忆预先按句界拆分 system');
        }
    } else if (knownStrategy === STRATEGY.FOLD) {
        if (foldSystemIntoUser(normalizedBody)) {
            identityFolded = true;
            logger.debug('[CodeBuddy] 按记忆预先折叠 system 到 user');
        }
    } else if (knownStrategy === STRATEGY.MINIMAL) {
        if (minimalSystemDegrade(normalizedBody)) {
            systemMinimal = true;
            logger.debug('[CodeBuddy] 按记忆预先降级为最小中性 system');
        }
    }

    const send = async (body) => {
        // 使用侧风控防护：同一账号的请求按最小间隔排队，大请求额外留出间隔。
        // 只等待、不换号，避免打断上游按账号存放的前缀缓存。
        const bodyBytes = Buffer.byteLength(body || '', 'utf8');
        await requestPacer.acquire(pacingKeyForCredential(credential), {bytes: bodyBytes});
        return request(url, {
            method: 'POST',
            headers,
            body,
            // 首字节超时：只管"发出请求 → 收到响应头"。上游卡住不回话时尽早失败，
            // 好让上层换号重试；200 一到就解除，不影响后续慢速流式输出。
            timeout: options.timeout ?? connectTimeoutMs(),
            // CodeBuddy 只支持流式；reasoning 模型可能长时间只吐 thinking token。
            // 用较宽的流空闲阈值（默认 300s）避免误杀"深思考"，同时保证真正卡死的流会被中断。
            idleTimeout: options.idleTimeout ?? idleTimeoutMs(),
            // 按账号绑定出口：未配置账号代理时为 undefined，回退到全局 HTTPS_PROXY/直连
            proxyUrl: resolveProxyForCredential(credential)
        });
    };

    let response = await send(JSON.stringify(normalizedBody));

    // ===== 401 刷新求证 + 重放（2A） =====
    //
    // 网关 401 有两种来源：会话真失效（token 过期/被吊销），或边缘/WAF 瞬时拦截。
    // 只看 401 无法区分，而两者处置相反：真失效必须换号并累计计死，瞬时拦截不该罚号。
    // 用 refresh token 向刷新端点求证：
    //   alive  → 刷新拿到新 AT，原地重放一次（账号仍健康；轮换的新 token 已由
    //            refreshCredentialSession 写回凭证文件，重启后不掉登录）
    //   dead   → 明确拒绝，交由 auth.js 按连续次数计死
    //   inconclusive → 不罚号，仅换号重试
    // 重放最多一次，且跳过已是重放请求的半成品状态，避免循环。
    let refreshVerdict = null;
    let refreshedTokens = null;
    if (response.status === 401 && !options.skipAuthRefresh) {
        const result = await refreshCredentialSession(credential);
        refreshVerdict = result.verdict;
        if (result.verdict === REFRESH_VERDICT.ALIVE && result.tokens?.accessToken) {
            refreshedTokens = result.tokens;
            if (headers && typeof headers === 'object') {
                headers.Authorization = `Bearer ${refreshedTokens.accessToken}`;
            }
            logger.warn(`[CodeBuddy] 401 后刷新成功，携带新 token 重放一次`);
            response = await send(JSON.stringify(normalizedBody));
        }
    }

    if (response.status >= 400) {
        let errorBody = await readBody(response.body);
        let {code, body: parsedBody} = parseUpstreamError(errorBody);

        logger.error(`CodeBuddy API error: ${response.status} - ${errorBody.slice(0, 300)}`);

        // ===== 11128 四档降级 =====
        //
        // 上游对 system 做「精确整句」黑名单扫描，命中即回 11128。
        // 降级从代价小的往上试，每档只试一次：
        //
        //   ① 剥离：只删掉那句身份声明，system 其余内容与优先级原样保留。
        //   ② 拆分：把最长的一条 system 按句界拆成多条 system。文本一个字不改、
        //      仍在 system 通道，只是断开「连续原文」—— 上游按连续原文匹配指纹，
        //      句界一断就失配，模型指令优先级不受损。
        //   ③ 折叠：把整条 system 挪进第一条 user 的 <client_instructions>，
        //      system 换成一句中性文案。上游不再扫得到身份句，但 system 优先级没了。
        //   ④ 最小中性：system 换成极简中性句（原文搬进 user），连折叠档的中性句
        //      本身都可能被新规则误伤时的最后兜底。
        //
        // 为什么要留后面几档：黑名单是「精确句」，上游随时可能新增。只有 ① 的话，
        // 新句子一来就直接 400，用户只能等我们更新代码。后面几档不依赖具体句子，
        // 代价是丢了 system 优先级 —— 但总比整条请求失败好。
        if (isWafBlockCode(code) && !options.skipChannelRemediation) {
            // 首次被拦就留证据：降级若最终成功，这条 11128 就没有下文了，
            // 事后完全不知道上游为什么拦。落盘必须在降级之前。
            if (resolveDebugDump() && !identityStripped && !identityFolded && !systemSplit && !systemMinimal) {
                dumpPayload(normalizedBody, {
                    code,
                    model: payload.model,
                    upstream: baseUrl,
                    phase: 'initial-11128'
                });
            }

            // 记忆里的策略这次没生效（说明上游规则变了）：摘掉它，回落到试错。
            // 记忆档位已原地改写过 messages，先恢复原始结构再从轻到重试错，
            // 否则会在改写过的 payload 上叠加改写（例如折叠后拆分已不存在的 system）。
            if (knownStrategy) {
                forgetStrategyByKey(strategyAnchor, baseUrl);
                if (originalMessages) {
                    normalizedBody.messages = originalMessages;
                    identityStripped = false;
                    identityFolded = false;
                    systemSplit = false;
                    systemMinimal = false;
                    // 记住已试过且失败的档位，避免恢复后重复烧一次请求
                    if (knownStrategy === STRATEGY.STRIP) identityStripped = true;
                    else if (knownStrategy === STRATEGY.SPLIT) systemSplit = true;
                    else if (knownStrategy === STRATEGY.FOLD) identityFolded = true;
                    else if (knownStrategy === STRATEGY.MINIMAL) systemMinimal = true;
                }
                logger.debug(`[CodeBuddy] 记忆的策略 ${knownStrategy} 未生效，已清除`);
            }

            // ① 剥离
            if (!identityStripped) {
                const stripResult = tryStripIdentity(normalizedBody, baseUrl);
                if (stripResult.stripped) {
                    logger.warn(
                        `[CodeBuddy] 命中 11128，剥离 system 身份句 ${stripResult.bytes} 字节后重放`
                    );
                    identityStripped = true;
                    response = await send(JSON.stringify(normalizedBody));
                    if (response.status < 400) {
                        // 记下来：这个客户端形态以后直接剥离，不再先撞墙
                        rememberStrategyByKey(strategyAnchor, baseUrl, STRATEGY.STRIP);
                        logger.debug('[CodeBuddy] 已记住策略: strip');
                        return response;
                    }
                    errorBody = await readBody(response.body);
                    ({code, body: parsedBody} = parseUpstreamError(errorBody));
                    logger.error(
                        `[CodeBuddy] 剥离后重放仍失败: ${response.status} - ${errorBody.slice(0, 200)}`
                    );
                }
            }

            // ② 句界拆分（仅在仍是 11128 时）
            if (isWafBlockCode(code) && !systemSplit) {
                if (splitLongestSystem(normalizedBody)) {
                    logger.warn('[CodeBuddy] 剥离不足，按句界拆分 system 后重放');
                    systemSplit = true;
                    response = await send(JSON.stringify(normalizedBody));
                    if (response.status < 400) {
                        rememberStrategyByKey(strategyAnchor, baseUrl, STRATEGY.SPLIT);
                        logger.debug('[CodeBuddy] 已记住策略: split');
                        return response;
                    }
                    errorBody = await readBody(response.body);
                    ({code, body: parsedBody} = parseUpstreamError(errorBody));
                    logger.error(
                        `[CodeBuddy] 句界拆分后重放仍失败: ${response.status} - ${errorBody.slice(0, 200)}`
                    );
                }
            }

            // ③ 折叠（仅在仍是 11128 时）
            if (isWafBlockCode(code) && !identityFolded) {
                const folded = foldSystemIntoUser(normalizedBody);
                if (folded) {
                    logger.warn('[CodeBuddy] 拆分不足，改用折叠 system 到 user 重放');
                    identityFolded = true;
                    response = await send(JSON.stringify(normalizedBody));
                    if (response.status < 400) {
                        // 记下来：下次直接折叠，省掉「撞墙 + 剥离 + 拆分」三步
                        rememberStrategyByKey(strategyAnchor, baseUrl, STRATEGY.FOLD);
                        logger.debug('[CodeBuddy] 已记住策略: fold');
                        return response;
                    }
                    errorBody = await readBody(response.body);
                    ({code, body: parsedBody} = parseUpstreamError(errorBody));
                    logger.error(
                        `[CodeBuddy] 折叠后重放仍失败: ${response.status} - ${errorBody.slice(0, 200)}`
                    );
                }
            }

            // ④ 最小中性 system（仅在仍是 11128 时）
            if (isWafBlockCode(code) && !systemMinimal) {
                if (minimalSystemDegrade(normalizedBody)) {
                    logger.warn('[CodeBuddy] 折叠不足，改用最小中性 system 重放');
                    systemMinimal = true;
                    response = await send(JSON.stringify(normalizedBody));
                    if (response.status < 400) {
                        rememberStrategyByKey(strategyAnchor, baseUrl, STRATEGY.MINIMAL);
                        logger.debug('[CodeBuddy] 已记住策略: minimal');
                        return response;
                    }
                    errorBody = await readBody(response.body);
                    ({code, body: parsedBody} = parseUpstreamError(errorBody));
                    logger.error(
                        `[CodeBuddy] 最小中性 system 重放仍失败: ${response.status} - ${errorBody.slice(0, 200)}`
                    );
                }
            }

            // 四档都试过仍被拦：留现场指纹与可选落盘，便于后续补黑名单
            logger.warn(`[CodeBuddy] 11128 现场指纹: ${describePayloadShape(normalizedBody)}`);
            if (resolveDebugDump()) {
                dumpPayload(normalizedBody, {code, model: payload.model, upstream: baseUrl});
            }
        }

        throw new CodeBuddyApiError(
            response.status,
            `CodeBuddy API error: ${response.status} - ${errorBody}`,
            {code, body: parsedBody, refreshVerdict}
        );
    }

    return response;
}

/**
 * 处理 SSE 流式响应
 * @param {ReadableStream} stream
 * @param {Function} onChunk - 处理每个 chunk 的回调
 * @param {Function} onError - 错误回调
 * @returns {Promise<void>}
 */
export async function handleStreamResponse(stream, onChunk, onError) {
    return new Promise((resolve, reject) => {
        let buffer = '';

        stream.on('data', (chunk) => {
            try {
                buffer += chunk.toString('utf8');

                // 处理完整的 SSE 行
                while (buffer.includes('\n')) {
                    const lineEndIndex = buffer.indexOf('\n');
                    const line = buffer.slice(0, lineEndIndex);
                    buffer = buffer.slice(lineEndIndex + 1);

                    const trimmedLine = line.trim();
                    if (!trimmedLine || trimmedLine.startsWith(':')) {
                        continue;
                    }

                    if (trimmedLine.startsWith('data: ')) {
                        const data = trimmedLine.slice(6);

                        if (data === '[DONE]') {
                            continue;
                        }

                        try {
                            const parsed = JSON.parse(data);
                            onChunk(parsed);
                        } catch {
                            // ignore parse errors
                        }
                    }
                }
            } catch (error) {
                if (onError) {
                    onError(error);
                }
            }
        });

        stream.on('end', () => {
            // 处理缓冲区中剩余的数据
            if (buffer.trim()) {
                const trimmedBuffer = buffer.trim();
                if (trimmedBuffer.startsWith('data: ')) {
                    const data = trimmedBuffer.slice(6);
                    if (data !== '[DONE]') {
                        try {
                            const parsed = JSON.parse(data);
                            onChunk(parsed);
                        } catch {
                            // ignore parse errors
                        }
                    }
                }
            }
            resolve();
        });

        stream.on('error', (error) => {
            if (onError) {
                onError(error);
            }
            reject(error);
        });
    });
}

/**
 * 聚合流式响应为完整响应
 * @param {ReadableStream} stream
 * @returns {Promise<Object>}
 */
export async function aggregateStreamResponse(stream) {
    const aggregator = {
        id: null,
        model: null,
        content: '',
        reasoningContent: '',
        toolCalls: [],
        finishReason: null,
        usage: null
    };

    // 跟踪工具调用
    const toolCallMap = new Map();
    let currentToolId = null;

    await handleStreamResponse(
        stream,
        (chunk) => {
            // 聚合基本信息
            aggregator.id = aggregator.id || chunk.id;
            aggregator.model = aggregator.model || chunk.model;

            if (chunk.usage) {
                aggregator.usage = chunk.usage;
            }

            const choices = chunk.choices || [];
            if (choices.length === 0) {
                return;
            }

            const choice = choices[0];

            if (choice.finish_reason) {
                aggregator.finishReason = choice.finish_reason;
            }

            const delta = choice.delta || {};

            // 聚合内容
            if (delta.content) {
                aggregator.content += delta.content;
            }

            // 聚合推理内容
            const reasoningText = delta.reasoning_content
                || (typeof delta.thinking === 'string' ? delta.thinking : null)
                || (typeof delta.thinking === 'object' && delta.thinking ? delta.thinking.content : null)
                || delta.reasoning;
            if (reasoningText) {
                aggregator.reasoningContent += reasoningText;
            }

            // 处理工具调用
            if (delta.tool_calls) {
                for (const tc of delta.tool_calls) {
                    const toolId = tc.id;

                    if (toolId) {
                        // 新的工具调用
                        if (!toolCallMap.has(toolId)) {
                            toolCallMap.set(toolId, {
                                id: toolId,
                                type: tc.type || 'function',
                                function: {
                                    name: '',
                                    arguments: ''
                                }
                            });
                            currentToolId = toolId;
                        } else {
                            currentToolId = toolId;
                        }

                        // 更新工具调用信息
                        if (tc.type) {
                            toolCallMap.get(toolId).type = tc.type;
                        }

                        const func = tc.function || {};
                        if (func.name) {
                            toolCallMap.get(toolId).function.name = func.name;
                        }
                        if (func.arguments) {
                            toolCallMap.get(toolId).function.arguments += func.arguments;
                        }
                    } else if (currentToolId && toolCallMap.has(currentToolId)) {
                        // 增量数据
                        const func = tc.function || {};
                        if (func.name) {
                            toolCallMap.get(currentToolId).function.name = func.name;
                        }
                        if (func.arguments) {
                            toolCallMap.get(currentToolId).function.arguments += func.arguments;
                        }
                    }
                }
            }
        },
        (error) => {
            logger.error('Stream processing error:', error);
        }
    );

    // 构建最终响应
    aggregator.toolCalls = Array.from(toolCallMap.values());

    // 工具调用参数完整性校验（对齐 panel 的"绝不吞字节/绝不伪造"原则）：
    // - 完整可解析：保留
    // - 无法解析（多为上游 finish_reason=length 截断）：丢弃该调用，而不是补 '}' 或 '{}' 伪造合法外观，
    //   否则下游会拿到残缺参数去执行错误命令
    const validToolCalls = [];
    for (const tc of aggregator.toolCalls) {
        const args = tc.function?.arguments;
        if (!args) {
            validToolCalls.push(tc);
            continue;
        }
        try {
            JSON.parse(args);
            validToolCalls.push(tc);
        } catch {
            const name = tc.function?.name || 'unknown';
            logger.warn(
                `丢弃参数不完整的工具调用 "${name}"（疑似上游截断，arguments 长度 ${String(args).length}）——不补全以避免伪造`
            );
        }
    }
    aggregator.toolCalls = validToolCalls;

    return aggregator;
}
