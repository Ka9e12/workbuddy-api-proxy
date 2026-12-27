/**
 * CodeBuddy 路由处理器 - 支持 OpenAI 直出和 Claude 兼容模式
 * 支持 Responses API WebSocket 端点
 * @module routes/codebuddy
 */

import {
    createChatCompletions,
    getModels,
    CodeBuddyApiError,
    upstreamErrorStatus,
    buildGatewayHint,
    realmKeyOf,
    isAccountRestrictedCode
} from '../services/codebuddy/api.js';
import {anthropicToOpenAI, openAIToAnthropic, ClaudeStreamState, SSEWriter} from '../services/codebuddy/translator.js';
import {
    rewriteOpenAIStream,
    injectBehaviorRules,
    extractConversationKey
} from '../transformer/shared-translator.js';
import {
    responsesRequestToChat,
    chatResponseToResponses,
    createResponsesStreamState,
    chatChunkToResponsesEvents,
    compactRequestToChat,
    chatResponseToCompact
} from '../transformer/responses-translator.js';
import {
    getCredential,
    indexOfCredential,
    noteUpstreamSuccess,
    noteUpstreamFailure,
    noteStreamOutcome
} from '../services/codebuddy/auth.js';
import {classifyStreamOutcome} from '../services/codebuddy/stream-outcome.js';
import {shouldFailover, resolveMaxAttempts, resolveFailoverDelay, DEFAULT_MAX_ATTEMPTS, DEFAULT_FAILOVER_DELAY_MS} from '../services/codebuddy/failover.js';
import {isAggregateModelName, getAggregateCandidates, isAggregateEnabled, getAggregateModel} from '../services/codebuddy/routing-config.js';
import {pickScopedModelTargets, mergeModelResults, mapCodebuddyModelName} from '../services/codebuddy/model-scope.js';
import {modelPermissionStore, isUnavailableKind} from '../services/codebuddy/model-permissions.js';
import {credentialStore} from '../services/codebuddy/credential-store.js';
import {calibrateForRequest, calibrateForModel, isCredentialBlocked} from '../services/codebuddy/credits-guard.js';
import {parseUsageQuota} from '../services/codebuddy/quota-window.js';
import {BLOCKED_DOMAINS, getCodebuddyBaseUrl} from '../services/codebuddy/config.js';
import {handleWSConnection} from '../services/ws/ws-server.js';
import {intEnv} from '../utils/env.js';
import {waitForFirstChunk} from '../utils/http-client.js';
import logger from '../utils/logger.js';

/**
 * 从上游 usage 中提取缓存命中 token 数
 * DeepSeek: prompt_cache_hit_tokens
 * OpenAI: prompt_tokens_details.cached_tokens
 */
function extractCacheHitTokens(usage) {
    if (!usage) return 0;
    if (usage.prompt_cache_hit_tokens) return usage.prompt_cache_hit_tokens;
    if (usage.prompt_tokens_details?.cached_tokens) return usage.prompt_tokens_details.cached_tokens;
    return 0;
}

/**
 * 记录上游 usage.quota 回报的窗口（权威额度数据，替代本地 5000 万 token / 24h 硬估算）。
 * 上游没有下发 quota（付费档/普通模型）时静默跳过。
 */
function recordQuotaWindow(realm, model, rawQuota, account = '') {
    if (!rawQuota) return;
    const quota = parseUsageQuota({quota: rawQuota});
    if (!quota) return;
    credentialStore.noteQuotaWindow({
        realm,
        model: quota.model || model || 'unknown',
        percent: quota.percent,
        resetAt: quota.resetAt,
        sharedModels: quota.sharedModels,
        account
    });
}

/**
 * 取账号分账键（凭证文件名）：多账号下用量与额度窗口要按号分开记，
 * 否则同站点两个号会互相覆盖/混在一起。取不到时返回空串（由 store 归入 unknown/default）。
 * @param {number} credIndex
 * @returns {string}
 */
function accountKeyOfCredIndex(credIndex) {
    if (!Number.isInteger(credIndex) || credIndex < 0) return '';
    try {
        const tm = credentialStore.getTokenManager();
        const entry = tm?.credentials?.[credIndex];
        const fp = entry?.filePath || '';
        return String(fp).split(/[\\/]/).pop() || '';
    } catch {
        return '';
    }
}

// 模型名映射已移到 services/codebuddy/model-scope.js，面板与网关共用同一份规则。
// 这里 import 进来供本模块使用，同时 re-export 保持既有调用方不变。
export {mapCodebuddyModelName};

/**
 * 选择用于统计记录的模型名
 * 优先使用上游返回的模型名，但如果上游返回的是端点 ID（ep- 前缀）等不可读标识，
 * 则回退到客户端请求的模型名
 */
function pickModelName(upstreamModel, clientModel) {
    if (upstreamModel && !upstreamModel.startsWith('ep-')) return upstreamModel;
    return clientModel || upstreamModel;
}

/**
 * 发送 JSON 响应
 */
function sendJson(res, status, data) {
    res.writeHead(status, {'Content-Type': 'application/json'});
    res.end(JSON.stringify(data));
}

/**
 * 发送 OpenAI 格式的错误响应
 * @param {number} status
 * @param {string} message
 * @param {string} [type='api_error']
 * @param {string} [hint] - 网关提示，作为并列补充字段（不替换 message）
 */
function sendOpenAIError(res, status, message, type = 'api_error', hint = '') {
    const error = {
        message: message,
        type: type,
        code: status
    };
    if (hint) error.gateway_hint = hint;
    const errorResponse = {error};
    res.writeHead(status, {'Content-Type': 'application/json'});
    res.end(JSON.stringify(errorResponse));
}

/**
 * 发送 Anthropic 格式的错误响应
 * @param {number} status
 * @param {string} message
 * @param {string} [hint] - 网关提示，作为并列补充字段（不替换 message）
 */
function sendAnthropicError(res, status, message, hint = '') {
    const error = {
        type: status === 401 ? 'authentication_error' : 'api_error',
        message: message
    };
    if (hint) error.gateway_hint = hint;
    const errorResponse = {type: 'error', error};
    sendJson(res, status, errorResponse);
}

/**
 * 检测并处理上游限速/错误，施加分级冷却
 * 按本次请求实际使用的凭证索引精确归因（替代全局 lastReturnedIndex，避免并发下标记错号）
 * @param {Error} error - 捕获的错误
 * @param {number} [credIndex] - 本次请求使用的凭证索引
 * @param {string} [model] - 本次请求的模型
 */
function handleUpstreamRateLimit(error, credIndex, model) {
    if (error instanceof CodeBuddyApiError) {
        noteUpstreamFailure(error, credIndex, model);
        // 顺手学一下权限：真实请求撞上「账号类型不支持这个模型」时记一笔，
        // 之后 /v1/models 就不再返回它，客户端（CC Switch 等）也就不会选到。
        // 只读记录，不影响账号调度。
        recordModelPermission(credIndex, model, error);
    }
}

/**
 * 把「这个模型对这个账号不可用」记进权限缓存
 * @param {number} credIndex
 * @param {string} model
 * @param {Error} error
 */
function recordModelPermission(credIndex, model, error) {
    if (!Number.isInteger(credIndex) || credIndex < 0 || !model) return;
    // 11140 是账号级风控封锁，不是「这个模型不可用」；不能把账号问题记到模型头上
    if (error instanceof CodeBuddyApiError && isAccountRestrictedCode(error.code)) return;
    const tm = credentialStore.getTokenManager();
    const entry = tm.credentials[credIndex];
    if (!entry?.filePath) return;
    const account = String(entry.filePath).split(/[\\/]/).pop();
    const data = entry.data || {};
    try {
        modelPermissionStore.recordBlocked({
            account,
            model,
            error,
            email: data.user_info?.email || data.user_id || '',
            baseUrl: data.base_url || ''
        });
    } catch (err) {
        // 权限缓存是锦上添花，写失败不能影响请求本身
        logger.debug(`记录模型权限失败: ${err.message}`);
    }
}

/**
 * 真实请求成功时，清掉该模型的「不可用」记录
 *
 * 为什么需要：权限不是永久的。用户升级套餐、或者上次只是额度用完，
 * 之后一次成功调用就证明它能用了，缓存必须跟着改回来——
 * 否则用户会看到「明明刚用成功过，列表里还标着不可用」。
 * @param {number} credIndex
 * @param {string} model
 */
function clearModelPermission(credIndex, model) {
    if (!Number.isInteger(credIndex) || credIndex < 0 || !model) return;
    const tm = credentialStore.getTokenManager();
    const entry = tm.credentials[credIndex];
    if (!entry?.filePath) return;
    const account = String(entry.filePath).split(/[\\/]/).pop();
    try {
        modelPermissionStore.recordAvailable(account, model);
    } catch (err) {
        logger.debug(`清除模型权限记录失败: ${err.message}`);
    }
}

/**
 * 流终态归因：把 classifyStreamOutcome 的结果落到账号状态上
 * - 上游 error 帧若带 status/code：构造 CodeBuddyApiError 交给既有分级逻辑（402/404/429/5xx 全部复用）
 * - 其余终态（成功/网络/空流/客户端断开）：走 noteStreamOutcome
 * @param {Object} opts
 * @param {number} opts.credIndex
 * @param {string} [opts.model]
 * @param {Error|null} [opts.error] - 流错误（若有）
 * @param {boolean} [opts.aborted]
 * @param {boolean} [opts.sawUpstreamErrorFrame]
 * @param {boolean} [opts.receivedAnyDelta]
 * @param {Object|null} [opts.errorFrame] - 解析出的上游 error 对象（可能带 status/code）
 */
function accountStreamOutcome({credIndex, model, error = null, aborted = false, sawUpstreamErrorFrame = false, receivedAnyDelta = false, errorFrame = null}) {
    if (!Number.isInteger(credIndex) || credIndex < 0) return;

    // 流被中断（网络错误/客户端断开）优先按中断归因——此时即使之前出现过 error 帧，
    // 也不是"上游业务失败"，不该罚账号
    if (error) {
        const outcome = classifyStreamOutcome({error, aborted, receivedAnyDelta});
        noteStreamOutcome(credIndex, outcome, {errorFrame});
        return;
    }

    // 上游业务错误帧带状态码：复用既有分级（避免 429 被误当 5xx）
    if (errorFrame && (errorFrame.status || errorFrame.code)) {
        handleUpstreamRateLimit(
            new CodeBuddyApiError(errorFrame.status ?? 502, errorFrame.message || 'Upstream error frame', {
                code: errorFrame.code ?? null
            }),
            credIndex,
            model
        );
        return;
    }

    const outcome = classifyStreamOutcome({aborted, sawUpstreamErrorFrame, receivedAnyDelta});
    // 带上 errorFrame：即便本分支按 5xx 语义记熔断，noteStreamOutcome 也会
    // 先识别渠道级错误码（6021/11128）并短路，不误罚账号
    noteStreamOutcome(credIndex, outcome, {errorFrame});

    // 流正常跑完就是「这个模型能用」的实证：清掉之前记的不可用
    // （升级套餐后、或上次只是额度用完，都会走到这里）
    if (outcome === 'success' && model) {
        clearModelPermission(credIndex, model);
    }
}

/**
 * 非流式请求成功后：清账号失败计数，并清掉该模型的「不可用」记录
 * @param {number} credIndex
 * @param {string} [model] - 成功用到的模型；传了就顺手更新权限缓存
 */
function noteNonStreamSuccess(credIndex, model) {
    noteUpstreamSuccess(credIndex);
    if (model) clearModelPermission(credIndex, model);
}

/**
 * 等上游首块内容的超时（毫秒）。
 *
 * 上游回了 200 头之后，正常情况下第一个数据块很快就到（推理模型还会有
 * thinking 帧）。这里不能用流空闲阈值（300s）——那是给"中途慢"留的余量；
 * 等首块是在判断"这个连接还活着吗"，超过一两分钟没动静就该换号重来了。
 */
function connectTimeoutForFirstChunk() {
    return intEnv('CODEBUDDY_FIRST_CHUNK_TIMEOUT_MS', {default: 60 * 1000, min: 0});
}

/**
 * 取本次请求所用 API Key 的 CodeBuddy 账号作用域
 *
 * 网关鉴权时挂在 `req._gatewayKey` 上；`allowedCredentialFiles` 三态：
 * null = 不限（老 Key 与默认 Key 都是这个值），数组 = 白名单。
 * @param {Object} req
 * @returns {null|string[]}
 */
function scopeOf(req) {
    return req?._gatewayKey?.allowedCredentialFiles ?? null;
}

// 国际站积分保护拦截时的错误提示（不自动降级，仅提示可改用免费模型）
const INTL_CREDITS_PROTECTED_MESSAGE = '国际站账号积分保护中（可用积分 ≤ 阈值），已暂停使用计费模型；可改用免费的 deepseek-v4.1-flash，或刷新积分后再试';

/**
 * 作用域内是否存在因积分保护被拦下的凭证（用于给出更明确的错误提示）
 * @param {Object} req
 * @param {string} [model]
 * @returns {boolean}
 */
function hasBlockedCredential(req, model) {
    try {
        const tm = credentialStore.getTokenManager();
        const allowed = scopeOf(req);
        const allowedSet = allowed === null || allowed === undefined ? null : new Set(allowed.map(String));
        for (const entry of tm.credentials) {
            const filename = String(entry.filePath || '').split(/[\\/]/).pop();
            if (allowedSet !== null && !allowedSet.has(filename)) continue;
            if (isCredentialBlocked(entry.data, model)) return true;
        }
    } catch {
        /* ignore */
    }
    return false;
}

/**
 * 获取凭证，若无可用凭证则返回错误
 * 网关层已统一完成客户端 API Key 鉴权
 * @param {Object} [opts]
 * @param {Object} [opts.req] - 原始请求（用于读取 Key 作用域）
 * @param {string} [opts.model] - 当前请求模型（用于模型级冷却判定）
 * @param {number[]} [opts.excludeIndexes] - 本次请求已失败过的账号
 * @param {boolean} [opts.preferDifferentSite] - 优先挑不同上游站点
 */
function getCredentialOrFail(opts = {}) {
    const {req, ...rest} = opts;
    const credential = getCredential({
        ...rest,
        allowedFilenames: scopeOf(req)
    });
    if (!credential) {
        if (hasBlockedCredential(req, rest.model)) {
            return {error: {status: 503, message: INTL_CREDITS_PROTECTED_MESSAGE}};
        }
        return {error: {status: 503, message: 'No available credentials'}};
    }
    return {credential};
}

/**
 * 作用域内还能用的账号数量（供 failover 判断值不值得重试）
 * @param {Object} req
 * @param {string} [model]
 * @returns {number}
 */
function countUsableCredentials(req, model) {
    const tm = credentialStore.getTokenManager();
    const allowed = scopeOf(req);
    const allowedSet = allowed === null || allowed === undefined ? null : new Set(allowed.map(String));
    let count = 0;
    for (let i = 0; i < tm.credentials.length; i++) {
        const entry = tm.credentials[i];
        const filename = String(entry.filePath || '').split(/[\\/]/).pop();
        if (allowedSet !== null && !allowedSet.has(filename)) continue;
        if (tm.disabledIndexes.includes(i)) continue;
        if (tm.isRateLimited(i)) continue;
        if (tm.isAccountRestricted(i)) continue;
        if (model && tm.isModelCooled(i, model)) continue;
        if (tm.isTokenExpired(entry.data)) continue;
        if (isCredentialBlocked(entry.data, model)) continue;
        count++;
    }
    return count;
}

/**
 * 作用域内、排除已试账号后，是否还存在其它站点的可用账号
 *
 * 11128（WAF 拦截）在同站点换号没有意义，只有跨站点换才可能绕开；
 * 池子里没有别的站点时就不该为了同一个拦截白等一轮 2 秒间隔。
 * @param {Object} req
 * @param {string} [model]
 * @param {number[]} [excludeIndexes]
 * @param {string} [failedSite]
 * @returns {boolean}
 */
function hasOtherSiteCredential(req, model, excludeIndexes = [], failedSite = '') {
    const tm = credentialStore.getTokenManager();
    const allowed = scopeOf(req);
    const allowedSet = allowed === null || allowed === undefined ? null : new Set(allowed.map(String));
    const excluded = new Set(excludeIndexes);
    for (let i = 0; i < tm.credentials.length; i++) {
        if (excluded.has(i)) continue;
        const entry = tm.credentials[i];
        const filename = String(entry.filePath || '').split(/[\\/]/).pop();
        if (allowedSet !== null && !allowedSet.has(filename)) continue;
        if (tm.disabledIndexes.includes(i)) continue;
        if (tm.isRateLimited(i)) continue;
        if (tm.isAccountRestricted(i)) continue;
        if (model && tm.isModelCooled(i, model)) continue;
        if (tm.isTokenExpired(entry.data)) continue;
        if (isCredentialBlocked(entry.data, model)) continue;
        if (tm._siteOf(i) === failedSite) continue;
        return true;
    }
    return false;
}

/**
 * 从聚合候选里解析出当前可用的「账号×模型」组合
 *
 * 聚合路由按用户拖好的顺序依次尝试，不走账号池的全局活跃号调度：
 * 跳过不在 Key 作用域内、禁用、过期、账号/模型冷却、以及已知无权限的组合。
 * @param {Object} req
 * @param {{account: string, model: string}} candidate
 * @returns {{index: number, credential: Object, account: string, model: string}|null}
 */
function resolveAggregateCandidate(req, candidate) {
    const tm = credentialStore.getTokenManager();
    const allowed = scopeOf(req);
    const allowedSet = allowed === null || allowed === undefined ? null : new Set(allowed.map(String));
    const account = String(candidate?.account || '').split(/[\\/]/).pop();
    const model = String(candidate?.model || '').trim();
    if (!account || !model) return null;
    if (allowedSet !== null && !allowedSet.has(account)) return null;
    const index = tm.credentials.findIndex(
        (c) => String(c.filePath || '').split(/[\\/]/).pop() === account
    );
    if (index < 0) return null;
    const entry = tm.credentials[index];
    if (tm.disabledIndexes.includes(index)) return null;
    if (tm.isRateLimited(index)) return null;
    if (tm.isAccountRestricted(index)) return null;
    if (tm.isModelCooled(index, model)) return null;
    if (tm.isTokenExpired(entry.data)) return null;
    if (isCredentialBlocked(entry.data, model)) return null;
    const verdict = modelPermissionStore.isBlocked(account, model);
    if (verdict.blocked && isUnavailableKind(verdict.kind)) return null;
    return {index, credential: entry.data, account, model};
}

/**
 * 按顺序尝试聚合候选（账号×模型），一个不行就切下一个
 * @param {Object} params
 * @param {Object} params.req
 * @param {string[]} params.candidates
 * @param {Function} params.send
 * @param {Function} [params.onFailure]
 * @param {number} params.retryDelayMs
 */
async function requestAggregateChain({req, candidates, send, onFailure, retryDelayMs}) {
    let lastError = null;
    let lastCredential = null;
    let lastMeta = {};
    let globalAttempt = 0;
    const tried = new Set();

    for (const candidate of candidates) {
        // 国际站积分保护：先用该候选账号做一次余额校准（观察区/过期才真正查询）
        try {
            const tm = credentialStore.getTokenManager();
            const account = String(candidate?.account || '').split(/[\\/]/).pop();
            const entry = tm.credentials.find((c) => String(c.filePath || '').split(/[\\/]/).pop() === account);
            if (entry && candidate?.model) {
                await calibrateForModel(entry, candidate.model);
            }
        } catch {
            /* 校准失败不阻塞主流程，由 isCredentialBlocked 的失败标记兜底 */
        }
        const resolved = resolveAggregateCandidate(req, candidate);
        if (!resolved) continue;
        const key = `${resolved.account}\u0000${resolved.model}`;
        if (tried.has(key)) continue;
        tried.add(key);

        const meta = {
            attempt: globalAttempt,
            modelAttempt: globalAttempt,
            isRetry: globalAttempt > 0,
            model: resolved.model,
            account: resolved.account,
            aggregate: true
        };
        globalAttempt++;

        try {
            const response = await send(resolved.credential, meta);
            return {response, credential: resolved.credential, credIndex: resolved.index, meta};
        } catch (error) {
            lastError = error;
            lastCredential = resolved.credential;
            lastMeta = meta;
            if (onFailure) onFailure(error, resolved.index, resolved.model);
            // 请求体不合法这类错误换谁都一样，直接抛；其余顺延到下一个候选
            if (!shouldFailover(error, {otherSiteAvailable: true})) throw error;
            logger.warn(
                `[CodeBuddy] 聚合候选失败，切换下一个（${resolved.account} / ${resolved.model}）：` +
                    `${error.message?.slice(0, 120) || error}`
            );
            if (retryDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
        }
    }

    if (lastError) throw lastError;
    const blocked = candidates.some((c) => {
        try {
            const tm = credentialStore.getTokenManager();
            const account = String(c?.account || '').split(/[\\/]/).pop();
            const entry = tm.credentials.find((e) => String(e.filePath || '').split(/[\\/]/).pop() === account);
            return entry && isCredentialBlocked(entry.data, c?.model);
        } catch {
            return false;
        }
    });
    throw Object.assign(new Error('No available aggregate candidates'), {
        status: 503,
        ...(blocked ? {message: INTL_CREDITS_PROTECTED_MESSAGE} : {}),
        credential: lastCredential,
        meta: lastMeta
    });
}

/**
 * 在同一请求内获取上游响应，失败时换号重试
 *
 * 为什么放在这里做：换号只发生在客户端下一次请求上，而客户端每次重试都要重新
 * 等一遍上游超时（首字节 120s），用户看到的就是"卡几分钟无提示"。给一次同请求内的
 * 换号机会，能把这段等待压缩成「一次超时 + 一次成功」。
 *
 * 安全边界：本函数只能在 `writeHead(200)` 之前调用。一旦开流就不能换号，
 * 否则会把两条上游的流拼成一条发给客户端。
 *
 * @param {Object} params
 * @param {Object} params.req - 原始请求（读 Key 作用域）
 * @param {string} [params.model]
 * @param {Function} params.send - (credential, meta) => Promise<response>
 *        meta.model 为本次尝试实际使用的模型（聚合路由时为候选模型），调用方据此重建 payload
 * @param {Function} [params.onFailure] - (error, credIndex, model) => void，用于归因冷却
 * @returns {Promise<{response: Object, credential: Object, credIndex: number, meta: Object}>}
 */
async function requestWithFailover({req, model, send, onFailure}) {
    const retryDelayMs = resolveFailoverDelay(
        intEnv('CODEBUDDY_FAILOVER_DELAY_MS', {default: DEFAULT_FAILOVER_DELAY_MS, min: 0, max: 60000})
    );
    const configuredMaxAttempts = intEnv('CODEBUDDY_FAILOVER_ATTEMPTS', {default: undefined, min: 1, max: 1000});

    // 聚合模型：按用户排好的「账号×模型」顺序依次尝试
    if (isAggregateModelName(model)) {
        return requestAggregateChain({
            req,
            candidates: getAggregateCandidates(),
            send,
            onFailure,
            retryDelayMs
        });
    }

    // 国际站积分保护：请求前先按作用域对国际站账号做定价准备与余额校准
    try {
        await calibrateForRequest({
            entries: credentialStore.getTokenManager().credentials,
            model,
            allowedFilenames: scopeOf(req)
        });
    } catch (err) {
        logger.warn(`[CodeBuddy] 积分保护校准失败: ${err.message}`);
    }

    const maxAttempts = resolveMaxAttempts(countUsableCredentials(req, model), configuredMaxAttempts);
    const triedIndexes = [];
    let lastError = null;
    let lastCredential = null;
    let lastMeta = {};

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
        const authResult = getCredentialOrFail({
            req,
            model,
            // 第一次不排除任何号；重试时排除已试过的，并优先换站点
            excludeIndexes: triedIndexes.length > 0 ? triedIndexes : undefined,
            preferDifferentSite: triedIndexes.length > 0
        });

        if (authResult.error) {
            if (lastError) break;
            throw Object.assign(new Error(authResult.error.message), {status: authResult.error.status});
        }

        const credential = authResult.credential;
        const credIndex = indexOfCredential(credential);
        const meta = {attempt, modelAttempt: attempt, isRetry: attempt > 0, model};
        try {
            const response = await send(credential, meta);
            return {response, credential, credIndex, meta};
        } catch (error) {
            lastError = error;
            lastCredential = credential;
            lastMeta = meta;

            // 先归因：让冷却/熔断照常生效，下一次选号就不会再挑它
            if (onFailure) onFailure(error, credIndex, model);

            if (credIndex >= 0) triedIndexes.push(credIndex);

            const moreAttemptsLeft = attempt + 1 < maxAttempts;
            const failedSite = credIndex >= 0 ? credentialStore.getTokenManager()._siteOf(credIndex) : '';
            const otherSiteAvailable = hasOtherSiteCredential(req, model, triedIndexes, failedSite);
            const canRetryAccount = shouldFailover(error, {otherSiteAvailable});
            // 非账号级错误：换号也不会成功，直接抛
            if (!canRetryAccount) throw error;
            if (!moreAttemptsLeft) throw error;

            logger.warn(
                `[CodeBuddy] 请求失败，换号重试（模型 ${model}，第 ${attempt + 2}/${maxAttempts} 次）：` +
                    `${error.message?.slice(0, 120) || error}`
            );

            // 换号之间留出间隔：连续换号猛撞上游只会触发更多 429/11128
            if (retryDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
        }
    }

    // 重试中把号用光了：抛最后一次的错误
    if (lastError) throw lastError;
    throw Object.assign(new Error('No available credentials'), {status: 503, credential: lastCredential, meta: lastMeta});
}

/**
 * 解析请求体
 */
async function parseBody(req) {
    const chunks = [];
    for await (const chunk of req) {
        chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString('utf8');
}

/**
 * 处理 OpenAI 格式的 /v1/chat/completions 请求 - 直接透传
 */
async function handleOpenAIChatCompletions(req, res) {
    let credIndex = -1;
    let model = null;
    let sessionKey = null;
    try {
        // 解析 OpenAI 格式的请求
        const body = await parseBody(req);
        const openAIPayload = JSON.parse(body);
        openAIPayload.model = mapCodebuddyModelName(openAIPayload.model);
        model = openAIPayload.model;

        // 从原始请求提取会话键，用于上游 prompt_cache_key（不再影响选号）
        sessionKey = extractConversationKey(req, openAIPayload);

        // 注入行为规则（统一在路由层注入一次，重试复用同一份 payload）
        openAIPayload.messages = injectBehaviorRules(openAIPayload.messages);

        // 选号 + 单次上游调用；失败时在同一请求内换号重试
        // （此时还没 writeHead，客户端一个字节都没收到，换号对它完全透明）
        const outcome = await requestWithFailover({
            req,
            model,
            onFailure: (error, idx, m) => handleUpstreamRateLimit(error, idx, m),
            send: (credential, meta) => {
                // 模型降级时本次尝试实际使用的模型以 meta.model 为准
                if (meta?.model && meta.model !== openAIPayload.model) openAIPayload.model = meta.model;
                return createChatCompletions(openAIPayload, {
                    credential,
                    conversationId: req.headers['x-conversation-id'],
                    sessionKey,
                    conversationRequestId: req.headers['x-conversation-request-id'],
                    conversationMessageId: req.headers['x-conversation-message-id'],
                    requestId: req.headers['x-request-id']
                });
            }
        });
        const response = outcome.response;
        credIndex = outcome.credIndex;
        const usedModel = outcome.meta?.model || model;
        model = usedModel;
        // 记账要按站点分开：国内站与国际站的积分是两套独立的账
        const realm = realmKeyOf(outcome.credential);
        const account = accountKeyOfCredIndex(credIndex);

        // 流式响应：使用 rewriteOpenAIStream 对 reasoning_content 做缓冲合并，避免 thinking 被逐 token 刷成多个块
        if (openAIPayload.stream) {
            res.writeHead(200, {
                'Content-Type': 'text/event-stream',
                'Cache-Control': 'no-cache',
                Connection: 'keep-alive'
            });

            rewriteOpenAIStream(
                res,
                response.body,
                (inputTokens, outputTokens, cacheHitTokens, credit, streamModel, streamQuota) => {
                    credentialStore.incrementApiCallCount();
                    credentialStore.incrementTokenUsage(inputTokens, outputTokens, cacheHitTokens);
                    credentialStore.incrementCreditUsage(credit);
                    credentialStore.recordDailyUsage(inputTokens, outputTokens, cacheHitTokens, credit, realm, streamModel || usedModel, account);
                    recordQuotaWindow(realm, streamModel || usedModel, streamQuota, account);
                },
                {
                    // 成功判定延后到流真正结束（而非拿到 200 响应头就记成功）
                    onStreamEnd: (facts) => accountStreamOutcome({credIndex, model, ...facts}),
                    onStreamError: (err, facts) =>
                        accountStreamOutcome({credIndex, model, error: err, aborted: res.destroyed, ...facts})
                }
            );
        } else {
            const {aggregateStreamResponse} = await import('../services/codebuddy/api.js');
            const aggregated = await aggregateStreamResponse(response.body);
            // 非流式：聚合成功返回后才记成功
            noteNonStreamSuccess(credIndex, model);

            const inputTokens = aggregated.usage ? aggregated.usage.prompt_tokens || 0 : 0;
            const outputTokens = aggregated.usage ? aggregated.usage.completion_tokens || 0 : 0;
            const cacheHitTokens = extractCacheHitTokens(aggregated.usage);
            const credit = aggregated.usage ? aggregated.usage.credit || 0 : 0;
            credentialStore.incrementApiCallCount();
            credentialStore.incrementTokenUsage(inputTokens, outputTokens, cacheHitTokens);
            credentialStore.incrementCreditUsage(credit);
            credentialStore.recordDailyUsage(inputTokens, outputTokens, cacheHitTokens, credit, realm, usedModel, account);
            recordQuotaWindow(realm, usedModel, aggregated.usage?.quota, account);

            const openAIResponse = {
                id: aggregated.id || `chatcmpl_${Date.now()}`,
                object: 'chat.completion',
                created: Math.floor(Date.now() / 1000),
                model: aggregated.model || openAIPayload.model,
                choices: [
                    {
                        index: 0,
                        message: {
                            role: 'assistant',
                            content: aggregated.content || null,
                            tool_calls: aggregated.toolCalls.length > 0 ? aggregated.toolCalls : undefined
                        },
                        finish_reason: aggregated.finishReason || 'stop'
                    }
                ],
                usage: aggregated.usage || {
                    prompt_tokens: 0,
                    completion_tokens: 0,
                    total_tokens: 0
                }
            };

            sendJson(res, 200, openAIResponse);
        }
    } catch (error) {
        logger.error('Failed to handle OpenAI chat completions:', error);
        handleUpstreamRateLimit(error, credIndex, model);
        sendOpenAIError(res, upstreamErrorStatus(error), error.message || 'Internal server error', 'api_error', buildGatewayHint(error, model));
    }
}

/**
 * 拉取并合并作用域内各站点的模型列表
 *
 * 分组与合并的规则在 `services/codebuddy/model-scope.js` 里，便于单测直接盯住
 * 「按 baseUrl 而不是 realm 分组」这条约束。
 *
 * **按权限过滤**：上游 `/v3/config` 给的是「客户端能看见的模型」，不是「你的账号能调的」。
 * 免费账号能看见 gpt-5.5 但一调就 11158，客户端（CC Switch 等）选了才报错。
 * 所以这里按「模型来源账号」查一遍已知权限，不可用的直接不返回。
 *
 * @param {null|string[]} allowedFilenames
 * @returns {Promise<{targets: Array, models: Array, filtered: Array}>}
 */
async function collectScopedModels(allowedFilenames) {
    const tm = credentialStore.getTokenManager();
    const targets = pickScopedModelTargets(tm, allowedFilenames);
    if (targets.length === 0) return {targets, models: [], filtered: []};

    const settled = await Promise.allSettled(
        targets.map(async ({baseUrl, account, credential}) => {
            const result = await getModels(credential);
            return {
                account,
                models: Array.isArray(result?.data) ? result.data : []
            };
        })
    );
    for (const outcome of settled) {
        if (outcome.status === 'rejected') {
            logger.warn('拉取站点模型列表失败:', outcome.reason?.message || outcome.reason);
        }
    }

    // 先合并去重，再按「该模型的来源账号」逐条查权限。
    // 同一个模型可能来自多个账号，只要有一个账号能用就保留。
    const merged = mergeModelResults(settled);
    const sourceAccounts = new Map();
    for (const outcome of settled) {
        if (outcome.status !== 'fulfilled') continue;
        const account = outcome.value.account;
        if (!account) continue;
        for (const m of outcome.value.models) {
            if (!m?.id) continue;
            if (!sourceAccounts.has(m.id)) sourceAccounts.set(m.id, []);
            sourceAccounts.get(m.id).push(account);
        }
    }

    const models = [];
    const filtered = [];
    for (const model of merged) {
        // 权限要按「真正发给上游的模型名」判断。
        // `gpt-5.5` 这类名字会在请求前被 mapCodebuddyModelName 改写成 kimi-k2.6，
        // 上游永远看不到 gpt-5.5，也就不会因为它没权限而失败——
        // 对客户端来说这个模型是可用的，不能过滤掉。
        const upstreamModel = mapCodebuddyModelName(model.id);
        const accounts = sourceAccounts.get(model.id) || [];

        // 没有任何来源账号信息时不做过滤（保守：宁可多给，也别把能用的藏起来）
        if (accounts.length === 0) {
            models.push(model);
            continue;
        }
        // 只要有一个来源账号能用就保留。
        // 注意：额度类（6004「今日用完」）不算不可用——明天就恢复，
        // 从列表里拿掉会让客户端以为这个模型不存在。
        const hasUsableAccount = accounts.some((acc) => {
            const verdict = modelPermissionStore.isBlocked(acc, upstreamModel);
            return !verdict.blocked || verdict.kind === 'quota';
        });
        if (hasUsableAccount) {
            models.push(model);
        } else {
            filtered.push({
                id: model.id,
                reason:
                    modelPermissionStore.isBlocked(accounts[0], upstreamModel).reason || '当前账号不可用'
            });
        }
    }

    return {targets, models, filtered};
}

/**
 * 处理 OpenAI 格式的 /v1/models 请求
 *
 * 按调用方 API Key 的作用域收窄：只返回被允许账号所属站点的模型。
 */
async function handleOpenAIModels(req, res) {
    try {
        const {targets, models, filtered} = await collectScopedModels(scopeOf(req));
        if (targets.length === 0) {
            sendOpenAIError(res, 503, 'No available credentials for this API key', 'api_error');
            return;
        }
        const aggregateModel = isAggregateEnabled() ? getAggregateModel() : null;
        if (models.length === 0 && !aggregateModel) {
            sendOpenAIError(res, 503, 'No available models for this API key', 'api_error');
            return;
        }
        if (filtered.length > 0) {
            logger.debug(
                `[CodeBuddy] /v1/models 按账号权限过滤掉 ${filtered.length} 个模型: ` +
                    filtered.map((f) => `${f.id}(${f.reason})`).join(', ')
            );
        }

        const data = models.map((model) => ({
            id: model.id,
            object: 'model',
            created: Math.floor(Date.now() / 1000),
            owned_by: model.vendor || 'codebuddy'
        }));
        // 聚合模型：开启后作为额外模型出现在列表里，选中它按「账号×模型」顺序链依次尝试
        if (aggregateModel && !data.some((m) => m.id === aggregateModel)) {
            data.push({
                id: aggregateModel,
                object: 'model',
                created: Math.floor(Date.now() / 1000),
                owned_by: 'auto',
                name: 'Auto Route'
            });
        }

        // 返回 OpenAI 格式
        sendJson(res, 200, {
            object: 'list',
            data
        });
    } catch (error) {
        logger.error('Failed to get OpenAI models:', error);
        sendOpenAIError(res, upstreamErrorStatus(error), error.message || 'Internal server error');
    }
}

/**
 * 处理 Anthropic 格式的 /v1/messages 请求
 */
async function handleAnthropicMessages(req, res) {
    let credIndex = -1;
    let model = null;
    let sessionKey = null;
    try {
        // 解析 Anthropic 格式的请求
        const body = await parseBody(req);
        const anthropicPayload = JSON.parse(body);

        // 转换为 OpenAI 格式（注意：会话键必须从原始 anthropicPayload 提取，
        // 转换后会丢弃 metadata 且首条 user 内容被改写）
        const openAIPayload = anthropicToOpenAI(anthropicPayload);
        openAIPayload.model = mapCodebuddyModelName(openAIPayload.model);
        model = openAIPayload.model;

        // 从原始请求提取会话键，用于上游 prompt_cache_key
        sessionKey = extractConversationKey(req, anthropicPayload);

        // 注入行为规则（translateMessages 不再内部注入，统一在路由层注入一次）
        openAIPayload.messages = injectBehaviorRules(openAIPayload.messages);

        // 选号 + 上游调用；失败时同请求内换号重试（此时尚未 writeHead）
        //
        // 流式请求要额外做一件事：**等首块内容**。上游回了 200 头却在吐正文前
        // 被掐断是实测会发生的偶发故障（出口节点抖动），如果直接 writeHead 再读流，
        // 这种失败就没法补救，客户端只能看到 200 + 中途 error（DSH 表现为
        // 「Unhandled stop reason: error」）。在 send 内部等首块，失败即抛错，
        // 自然走下面的换号重试 —— 此时还没向客户端写任何字节，重试是安全的。
        let firstChunk = null;
        const outcome = await requestWithFailover({
            req,
            model,
            onFailure: (error, idx, m) => handleUpstreamRateLimit(error, idx, m),
            send: async (credential, meta) => {
                // 每次尝试都重置：换号重试时不能残留上一次的字节
                firstChunk = null;
                if (meta?.model && meta.model !== openAIPayload.model) openAIPayload.model = meta.model;
                const response = await createChatCompletions(openAIPayload, {
                    credential,
                    conversationId: req.headers['x-conversation-id'],
                    sessionKey,
                    conversationRequestId: req.headers['x-conversation-request-id'],
                    conversationMessageId: req.headers['x-conversation-message-id'],
                    requestId: req.headers['x-request-id']
                });
                if (anthropicPayload.stream) {
                    const {firstChunk: chunk} = await waitForFirstChunk(response.body, {
                        timeout: connectTimeoutForFirstChunk(),
                        // 必须传 request：首内容前断流只会在 req 上发 error
                        request: response.request
                    });
                    firstChunk = chunk;
                }
                return response;
            }
        });
        const response = outcome.response;
        credIndex = outcome.credIndex;
        model = outcome.meta?.model || model;
        const realm = realmKeyOf(outcome.credential);
        const account = accountKeyOfCredIndex(credIndex);

        // 判断是否为流式响应
        if (anthropicPayload.stream) {
            // 流式响应
            res.writeHead(200, {
                'Content-Type': 'text/event-stream',
                'Cache-Control': 'no-cache',
                Connection: 'keep-alive'
            });

            const writer = new SSEWriter(res);
            const state = new ClaudeStreamState(writer);

            const responseBody = response.body;

            // 客户端断开（DSH 取消请求、超时、用户按停止）时必须**主动关掉上游流**。
            //
            // 不关的后果：上游继续吐数据，代理继续往已死的 socket 写，
            // 最终由内核回一个 ECONNRESET 砸在 req 上，日志里出现
            // 「请求错误: read ECONNRESET」+「Stream error: aborted」——
            // 看着像上游故障，实际是本地连接泄漏造成的假象，还会污染账号统计。
            //
            // 这里用 req.socket 的 'close' 而不是 res 的：res 在 writeHead 之后
            // 可能已有状态，socket 的 close 才是连接真正断开的信号。
            let upstreamAborted = false;
            const onClientGone = () => {
                if (upstreamAborted) return;
                upstreamAborted = true;
                try {
                    responseBody?.destroy?.();
                } catch {
                    /* 已销毁，忽略 */
                }
            };
            res.on('close', onClientGone);
            req.on('aborted', onClientGone);

            let buffer = Buffer.alloc(0);
            let partialTextBuffer = '';
            let streamInputTokens = 0;
            let streamOutputTokens = 0;
            let streamCacheHitTokens = 0;
            let streamCredit = 0;
            let streamModel = '';
            let streamQuota = null;
            let sawUpstreamErrorFrame = false;
            let receivedAnyDelta = false;
            let upstreamErrorFrame = null;

            // 等首块时已经消费掉的字节必须原样喂回来，否则开头的事件会丢
            // （典型表现：客户端收不到 message_start，或首个 delta 内容缺失）。
            const consumeChunk = (chunk) => {
                buffer = Buffer.concat([buffer, chunk]);

                let start = 0;
                let newLineIndex;

                while ((newLineIndex = buffer.indexOf(10, start)) !== -1) {
                    const line = buffer.toString('utf8', start, newLineIndex).trim();
                    start = newLineIndex + 1;

                    if (!line || line.startsWith(':')) continue;
                    if (!line.startsWith('data: ')) continue;

                    const raw = line.slice(6).trim();
                    if (raw === '[DONE]') continue;

                    let data;
                    try {
                        data = JSON.parse(raw);
                    } catch {
                        continue;
                    }

                    // 上游业务错误帧（限流/审核等可能伪装成正常结束）
                    if (data.error) {
                        sawUpstreamErrorFrame = true;
                        upstreamErrorFrame = data.error;
                    }

                    const choice = data.choices?.[0];
                    const delta = choice?.delta;
                    if (choice || delta) receivedAnyDelta = true;

                    if (data.usage) {
                        streamInputTokens = data.usage.prompt_tokens || 0;
                        streamOutputTokens = data.usage.completion_tokens || 0;
                        streamCacheHitTokens = extractCacheHitTokens(data.usage);
                        streamCredit = data.usage.credit || 0;
                        if (data.usage.quota && typeof data.usage.quota === 'object') streamQuota = data.usage.quota;
                    }
                    if (data.model) streamModel = data.model;

                    state.startMessage(data.model);

                    // 提取推理文本：delta.thinking 可能是字符串或对象 { content, signature }
                    let reasoningText = null;
                    let signature = null;

                    if (delta?.reasoning_content) {
                        reasoningText = delta.reasoning_content;
                    } else if (typeof delta?.thinking === 'string') {
                        reasoningText = delta.thinking;
                    } else if (typeof delta?.thinking === 'object' && delta.thinking !== null) {
                        reasoningText = delta.thinking.content || null;
                        signature = delta.thinking.signature || null;
                    } else if (delta?.thought) {
                        reasoningText = typeof delta.thought === 'string' ? delta.thought : null;
                    } else if (delta?.reasoning) {
                        reasoningText = typeof delta.reasoning === 'string' ? delta.reasoning : null;
                    }

                    if (!signature) {
                        signature =
                            delta?.reasoning_signature ||
                            (choice?.finish_reason === 'thinking' ? Date.now().toString() : null);
                    }

                    if (reasoningText) {
                        state.appendThinking(reasoningText);
                    }
                    if (signature) {
                        state.closeThinking(signature);
                    }

                    if (Array.isArray(delta?.tool_calls)) {
                        for (const tool of delta.tool_calls) {
                            const idx = tool.index;
                            if (tool.function?.name) {
                                // 传入 kimi 返回的原始 tool.id，保证 tool_use_id 与上游 tool_call_id 一致
                                // 否则 Claude Code 下一轮 tool_result 携带的 id 将无法被 kimi 识别，导致 invoke model error
                                state.startTool(idx, tool.function.name, tool.id);
                            }
                            if (tool.function?.arguments) {
                                state.appendToolArgs(idx, tool.function.arguments);
                            }
                        }
                    }

                    // 判断是否有推理内容（使用已提取的 reasoningText 避免重复逻辑）
                    if (delta?.content && !reasoningText) {
                        partialTextBuffer += delta.content;
                    }

                    if (choice?.finish_reason) {
                        if (partialTextBuffer) {
                            state.appendText(partialTextBuffer);
                            partialTextBuffer = '';
                        }

                        if (choice.finish_reason === 'tool_calls') {
                            state.finalStopReason = 'tool_use';
                        } else if (choice.finish_reason === 'length') {
                            state.finalStopReason = 'max_tokens';
                        } else {
                            state.finalStopReason = 'end_turn';
                        }
                    }
                }

                if (start > 0) {
                    buffer = buffer.subarray(start);
                }
            };

            // 先处理等首块时已经读到的字节，再挂正常监听
            if (firstChunk && firstChunk.length > 0) {
                consumeChunk(firstChunk);
            }
            responseBody.on('data', consumeChunk);

            responseBody.on('end', () => {
                if (partialTextBuffer) {
                    state.appendText(partialTextBuffer);
                    partialTextBuffer = '';
                }
                state.endMessage(state.finalStopReason, {
                    inputTokens: streamInputTokens,
                    outputTokens: streamOutputTokens,
                    cacheHitTokens: streamCacheHitTokens
                });
                credentialStore.incrementApiCallCount();
                credentialStore.incrementTokenUsage(streamInputTokens, streamOutputTokens, streamCacheHitTokens);
                credentialStore.incrementCreditUsage(streamCredit);
                credentialStore.recordDailyUsage(streamInputTokens, streamOutputTokens, streamCacheHitTokens, streamCredit, realm, model, account);
                recordQuotaWindow(realm, streamModel || model, streamQuota, account);
                res.end();
                // 成功判定延后到流真正结束；若中途出现过 error 帧，按上游失败归因
                accountStreamOutcome({
                    credIndex,
                    model,
                    sawUpstreamErrorFrame,
                    receivedAnyDelta,
                    errorFrame: upstreamErrorFrame
                });
            });

            responseBody.on('error', (err) => {
                // 客户端主动断开会让我们 destroy 上游流，这里的 err 是那次销毁的副产物，
                // 不是上游故障。按普通信息记录，别用 ERROR 吓人，也别归咎账号。
                if (upstreamAborted) {
                    logger.info(`[CodeBuddy] 客户端已断开，停止读取上游流: ${err?.code || err?.message || ''}`);
                    accountStreamOutcome({
                        credIndex,
                        model,
                        error: err,
                        aborted: true,
                        sawUpstreamErrorFrame,
                        receivedAnyDelta
                    });
                    return;
                }
                logger.error('Stream error:', err);
                // 上游流中断：走 Anthropic 的 error 事件通道。不要把
                // stop_reason 写成 'error'——协议没有这个值，客户端会报
                // 「Unhandled stop reason: error」而不是可读的上游错误。
                state.emitError('模型请求异常，请稍后重试。\n' + (err?.message || ''));
                res.end();
                // 修复此前"流中途失败不入账"的缺口
                accountStreamOutcome({
                    credIndex,
                    model,
                    error: err,
                    aborted: res.destroyed,
                    sawUpstreamErrorFrame,
                    receivedAnyDelta
                });
            });
        } else {
            // 非流式响应
            const {aggregateStreamResponse} = await import('../services/codebuddy/api.js');
            const aggregated = await aggregateStreamResponse(response.body);
            noteNonStreamSuccess(credIndex, model);

            const inputTokens = aggregated.usage ? aggregated.usage.prompt_tokens || 0 : 0;
            const outputTokens = aggregated.usage ? aggregated.usage.completion_tokens || 0 : 0;
            const cacheHitTokens = extractCacheHitTokens(aggregated.usage);
            const credit = aggregated.usage ? aggregated.usage.credit || 0 : 0;
            credentialStore.incrementApiCallCount();
            credentialStore.incrementTokenUsage(inputTokens, outputTokens, cacheHitTokens);
            credentialStore.incrementCreditUsage(credit);
            credentialStore.recordDailyUsage(inputTokens, outputTokens, cacheHitTokens, credit, realm, model, account);
            recordQuotaWindow(realm, model, aggregated.usage?.quota, account);

            const openAIResponse = {
                id: aggregated.id || `msg_${Date.now()}`,
                object: 'chat.completion',
                created: Math.floor(Date.now() / 1000),
                model: aggregated.model || openAIPayload.model,
                choices: [
                    {
                        index: 0,
                        message: {
                            role: 'assistant',
                            content: aggregated.content || null,
                            tool_calls: aggregated.toolCalls.length > 0 ? aggregated.toolCalls : undefined
                        },
                        finish_reason: aggregated.finishReason || 'stop',
                        logprobs: null
                    }
                ],
                usage: aggregated.usage || {
                    prompt_tokens: 0,
                    completion_tokens: 0,
                    total_tokens: 0
                }
            };

            const anthropicResponse = openAIToAnthropic(openAIResponse);

            sendJson(res, 200, anthropicResponse);
        }
    } catch (error) {
        logger.error('Failed to handle Anthropic messages:', error);
        handleUpstreamRateLimit(error, credIndex, model);
        sendAnthropicError(res, upstreamErrorStatus(error), error.message || 'Internal server error', buildGatewayHint(error, model));
    }
}

/**
 * 处理 Anthropic 格式的 /v1/messages/count_tokens
 */
async function handleAnthropicCountTokens(req, res) {
    try {
        // 本地估算，不调用上游：无需检查凭证
        const body = await parseBody(req);
        const anthropicPayload = JSON.parse(body);

        const text = JSON.stringify(anthropicPayload.messages);
        const estimatedTokens = Math.ceil(text.length / 4);

        sendJson(res, 200, {input_tokens: estimatedTokens});
    } catch (error) {
        logger.error('Failed to count tokens:', error);
        sendAnthropicError(res, 500, error.message || 'Internal server error');
    }
}

/**
 * 处理 Anthropic 格式的 /v1/models
 */
async function handleAnthropicModels(req, res) {
    try {
        const {targets, models, filtered} = await collectScopedModels(scopeOf(req));
        if (targets.length === 0) {
            sendAnthropicError(res, 503, 'No available credentials for this API key');
            return;
        }
        const aggregateModel = isAggregateEnabled() ? getAggregateModel() : null;
        if (models.length === 0 && !aggregateModel) {
            sendAnthropicError(res, 503, 'No available models for this API key');
            return;
        }
        if (filtered.length > 0) {
            logger.debug(
                `[CodeBuddy] /anthropic/v1/models 按账号权限过滤掉 ${filtered.length} 个模型: ` +
                    filtered.map((f) => `${f.id}(${f.reason})`).join(', ')
            );
        }

        const data = models.map((model) => ({
            id: model.id,
            object: 'model',
            created: 0,
            owned_by: model.vendor || 'codebuddy',
            name: model.name,
            capabilities: {}
        }));
        if (aggregateModel && !data.some((m) => m.id === aggregateModel)) {
            data.push({
                id: aggregateModel,
                object: 'model',
                created: 0,
                owned_by: 'auto',
                name: 'Auto Route',
                capabilities: {}
            });
        }

        sendJson(res, 200, {
            data,
            object: 'list'
        });
    } catch (error) {
        logger.error('Failed to get Anthropic models:', error);
        sendAnthropicError(res, upstreamErrorStatus(error), error.message || 'Internal server error');
    }
}

/**
 * 处理 OpenAI Responses API 请求 (/codebuddy/v1/responses)
 * 将 Responses 格式转为 Chat Completions 发给上游，再将响应转回 Responses 格式
 */
async function handleResponsesAPI(req, res) {
    let credIndex = -1;
    let model = null;
    let sessionKey = null;
    try {
        const body = await parseBody(req);
        const responsesReq = JSON.parse(body);

        // Responses -> Chat Completions
        const chatReq = responsesRequestToChat(responsesReq);
        chatReq.model = mapCodebuddyModelName(chatReq.model);
        model = chatReq.model;

        // 从原始 responsesReq（含 input）提取会话键，用于上游 prompt_cache_key
        sessionKey = extractConversationKey(req, responsesReq);

        chatReq.messages = injectBehaviorRules(chatReq.messages);

        // 选号 + 上游调用；失败时同请求内换号重试（此时尚未 writeHead）
        const outcome = await requestWithFailover({
            req,
            model,
            onFailure: (error, idx, m) => handleUpstreamRateLimit(error, idx, m),
            send: (credential, meta) => {
                if (meta?.model && meta.model !== chatReq.model) chatReq.model = meta.model;
                return createChatCompletions(chatReq, {
                    credential,
                    conversationId: req.headers['x-conversation-id'],
                    sessionKey,
                    conversationRequestId: req.headers['x-conversation-request-id'],
                    conversationMessageId: req.headers['x-conversation-message-id'],
                    requestId: req.headers['x-request-id']
                });
            }
        });
        const response = outcome.response;
        credIndex = outcome.credIndex;
        model = outcome.meta?.model || model;
        const realm = realmKeyOf(outcome.credential);
        const account = accountKeyOfCredIndex(credIndex);

        if (responsesReq.stream) {
            // 流式：解析 Chat SSE -> Responses SSE
            res.writeHead(200, {
                'Content-Type': 'text/event-stream',
                'Cache-Control': 'no-cache',
                Connection: 'keep-alive'
            });

            const streamState = createResponsesStreamState();
            let buffer = Buffer.alloc(0);
            let streamInputTokens = 0;
            let streamOutputTokens = 0;
            let streamCacheHitTokens = 0;
            let streamCredit = 0;
            let streamModel = '';
            let streamQuota = null;
            let sawUpstreamErrorFrame = false;
            let receivedAnyDelta = false;
            let upstreamErrorFrame = null;

            response.body.on('data', (chunk) => {
                buffer = Buffer.concat([buffer, chunk]);
                let start = 0;
                let newLineIndex;
                while ((newLineIndex = buffer.indexOf(10, start)) !== -1) {
                    const line = buffer.toString('utf8', start, newLineIndex).trim();
                    start = newLineIndex + 1;
                    if (!line || line.startsWith(':')) continue;
                    if (!line.startsWith('data: ')) continue;
                    const raw = line.slice(6).trim();
                    if (raw === '[DONE]') continue;

                    let data;
                    try { data = JSON.parse(raw); } catch { continue; }

                    // 上游业务错误帧（可能伪装成正常结束）
                    if (data.error) {
                        sawUpstreamErrorFrame = true;
                        upstreamErrorFrame = data.error;
                    }
                    if (data.choices?.[0] || data.usage) receivedAnyDelta = true;

                    if (data.usage) {
                        streamInputTokens = data.usage.prompt_tokens || 0;
                        streamOutputTokens = data.usage.completion_tokens || 0;
                        streamCacheHitTokens = extractCacheHitTokens(data.usage);
                        streamCredit = data.usage.credit || 0;
                        if (data.usage.quota && typeof data.usage.quota === 'object') streamQuota = data.usage.quota;
                    }
                    if (data.model) streamModel = data.model;

                    const events = chatChunkToResponsesEvents(data, streamState);
                    for (const ev of events) {
                        res.write(`event: ${ev.event}\ndata: ${JSON.stringify(ev.data)}\n\n`);
                    }
                }
                if (start > 0) buffer = buffer.subarray(start);
            });

            response.body.on('end', () => {
                // 如果没有正常完成，兜底发送 response.completed
                if (!streamState.started || !streamState.finished) {
                    if (streamState.reasoningOpen) {
                        res.write(`event: response.reasoning_summary_part.done\ndata: ${JSON.stringify({type: 'response.reasoning_summary_part.done', output_index: streamState.outputIndex, summary_index: 0, item_id: streamState.reasoningItemId, part: {type: 'summary_text', text: streamState.reasoningText}})}\n\n`);
                        res.write(`event: response.output_item.done\ndata: ${JSON.stringify({type: 'response.output_item.done', output_index: streamState.outputIndex, item: {type: 'reasoning', id: streamState.reasoningItemId, status: 'completed', summary: [{type: 'summary_text', text: streamState.reasoningText}]}})}\n\n`);
                        streamState.outputIndex++;
                    }
                    if (streamState.messageOpen) {
                        res.write(`event: response.content_part.done\ndata: ${JSON.stringify({type: 'response.content_part.done', output_index: streamState.outputIndex, content_index: 0, part: {type: 'output_text', text: streamState.textBuffer, annotations: []}})}\n\n`);
                        res.write(`event: response.output_item.done\ndata: ${JSON.stringify({type: 'response.output_item.done', output_index: streamState.outputIndex, item: {type: 'message', id: streamState.currentMessageId, status: 'completed', role: 'assistant', content: [{type: 'output_text', text: streamState.textBuffer, annotations: []}]}})}\n\n`);
                    }
                    res.write(`event: response.completed\ndata: ${JSON.stringify({type: 'response.completed', response: {id: streamState.responseId, object: 'response', created_at: Math.floor(Date.now() / 1000), status: 'completed', model: streamModel || 'unknown', output: [], usage: {input_tokens: streamInputTokens, output_tokens: streamOutputTokens, total_tokens: streamInputTokens + streamOutputTokens}}})}\n\n`);
                }
                credentialStore.incrementApiCallCount();
                credentialStore.incrementTokenUsage(streamInputTokens, streamOutputTokens, streamCacheHitTokens);
                credentialStore.incrementCreditUsage(streamCredit);
                credentialStore.recordDailyUsage(streamInputTokens, streamOutputTokens, streamCacheHitTokens, streamCredit, realm, model, account);
                recordQuotaWindow(realm, streamModel || model, streamQuota, account);
                res.end();
                // 成功判定延后到流真正结束；若中途出现过 error 帧，按上游失败归因
                accountStreamOutcome({
                    credIndex,
                    model,
                    sawUpstreamErrorFrame,
                    receivedAnyDelta,
                    errorFrame: upstreamErrorFrame
                });
            });

            response.body.on('error', (err) => {
                logger.error('Responses stream error:', err);
                res.end();
                // 修复此前"流中途失败不入账"的缺口
                accountStreamOutcome({
                    credIndex,
                    model,
                    error: err,
                    aborted: res.destroyed,
                    sawUpstreamErrorFrame,
                    receivedAnyDelta
                });
            });
        } else {
            // 非流式
            const {aggregateStreamResponse} = await import('../services/codebuddy/api.js');
            const aggregated = await aggregateStreamResponse(response.body);
            noteNonStreamSuccess(credIndex, model);

            const inputTokens = aggregated.usage?.prompt_tokens || 0;
            const outputTokens = aggregated.usage?.completion_tokens || 0;
            const cacheHitTokens = extractCacheHitTokens(aggregated.usage);
            const credit = aggregated.usage?.credit || 0;
            credentialStore.incrementApiCallCount();
            credentialStore.incrementTokenUsage(inputTokens, outputTokens, cacheHitTokens);
            credentialStore.incrementCreditUsage(credit);
            credentialStore.recordDailyUsage(inputTokens, outputTokens, cacheHitTokens, credit, realm, model, account);
            recordQuotaWindow(realm, model, aggregated.usage?.quota, account);

            const chatResponse = {
                id: aggregated.id || `chatcmpl_${Date.now()}`,
                object: 'chat.completion',
                created: Math.floor(Date.now() / 1000),
                model: aggregated.model || chatReq.model,
                choices: [{
                    index: 0,
                    message: {
                        role: 'assistant',
                        content: aggregated.content || null,
                        reasoning_content: aggregated.reasoningContent || undefined,
                        tool_calls: aggregated.toolCalls.length > 0 ? aggregated.toolCalls : undefined
                    },
                    finish_reason: aggregated.finishReason || 'stop'
                }],
                usage: aggregated.usage || {prompt_tokens: 0, completion_tokens: 0, total_tokens: 0}
            };

            sendJson(res, 200, chatResponseToResponses(chatResponse));
        }
    } catch (error) {
        logger.error('Failed to handle Responses API:', error);
        handleUpstreamRateLimit(error, credIndex, model);
        sendOpenAIError(res, upstreamErrorStatus(error), error.message || 'Internal server error', 'api_error', buildGatewayHint(error, model));
    }
}

/**
 * 处理 OpenAI Responses Compact 请求 (/codebuddy/v1/responses/compact)
 */
async function handleResponsesCompact(req, res) {
    let credIndex = -1;
    let model = null;
    let sessionKey = null;
    try {
        const body = await parseBody(req);
        const compactReq = JSON.parse(body);

        // Compact -> Chat Completions
        const chatReq = compactRequestToChat(compactReq);
        chatReq.model = mapCodebuddyModelName(chatReq.model);
        model = chatReq.model;

        // 从原始 compactReq 提取会话键，用于上游 prompt_cache_key
        sessionKey = extractConversationKey(req, compactReq);

        chatReq.messages = injectBehaviorRules(chatReq.messages);

        // 选号 + 上游调用；失败时同请求内换号重试
        const outcome = await requestWithFailover({
            req,
            model,
            onFailure: (error, idx, m) => handleUpstreamRateLimit(error, idx, m),
            send: (credential, meta) => {
                if (meta?.model && meta.model !== chatReq.model) chatReq.model = meta.model;
                return createChatCompletions(chatReq, {
                    credential,
                    conversationId: req.headers['x-conversation-id'],
                    sessionKey
                });
            }
        });
        const response = outcome.response;
        credIndex = outcome.credIndex;
        model = outcome.meta?.model || model;
        const realm = realmKeyOf(outcome.credential);
        const account = accountKeyOfCredIndex(credIndex);

        const {aggregateStreamResponse} = await import('../services/codebuddy/api.js');
        const aggregated = await aggregateStreamResponse(response.body);
        // 非流式：聚合成功返回后才记成功
        noteNonStreamSuccess(credIndex, model);

        const inputTokens = aggregated.usage?.prompt_tokens || 0;
        const outputTokens = aggregated.usage?.completion_tokens || 0;
        const cacheHitTokens = extractCacheHitTokens(aggregated.usage);
        const credit = aggregated.usage?.credit || 0;
        credentialStore.incrementApiCallCount();
        credentialStore.incrementTokenUsage(inputTokens, outputTokens, cacheHitTokens);
        credentialStore.incrementCreditUsage(credit);
        credentialStore.recordDailyUsage(inputTokens, outputTokens, cacheHitTokens, credit, realm, model, account);
        recordQuotaWindow(realm, model, aggregated.usage?.quota, account);

        const chatResponse = {
            id: aggregated.id || `chatcmpl_${Date.now()}`,
            object: 'chat.completion',
            created: Math.floor(Date.now() / 1000),
            model: aggregated.model || chatReq.model,
            choices: [{
                index: 0,
                message: {role: 'assistant', content: aggregated.content || null},
                finish_reason: aggregated.finishReason || 'stop'
            }],
            usage: aggregated.usage || {prompt_tokens: 0, completion_tokens: 0, total_tokens: 0}
        };

        sendJson(res, 200, chatResponseToCompact(chatResponse));
    } catch (error) {
        logger.error('Failed to handle Responses Compact:', error);
        handleUpstreamRateLimit(error, credIndex, model);
        sendOpenAIError(res, upstreamErrorStatus(error), error.message || 'Internal server error', 'api_error', buildGatewayHint(error, model));
    }
}

/**
 * 处理凭证管理端点
 */
async function handleCredentials(req, res, method, pathname) {
    const tm = credentialStore.getTokenManager();

    try {
        // GET /v1/credentials - 列出所有凭证
        if (method === 'GET' && pathname === '/v1/credentials') {
            const credentials = tm.getCredentialsInfo();
            sendJson(res, 200, {credentials});
            return;
        }

        // GET /v1/credentials/current - 获取当前凭证
        if (method === 'GET' && pathname === '/v1/credentials/current') {
            const info = tm.getCurrentCredentialInfo();
            sendJson(res, 200, info);
            return;
        }

        // POST /v1/credentials - 添加新凭证
        if (method === 'POST' && pathname === '/v1/credentials') {
            const body = await parseBody(req);
            const data = JSON.parse(body);

            if (!data.bearer_token) {
                sendOpenAIError(res, 400, 'bearer_token is required');
                return;
            }

            // 阻止使用已废弃域名
            try {
                const credentialHost = new URL(getCodebuddyBaseUrl(data.base_url)).host;
                if (BLOCKED_DOMAINS.includes(credentialHost)) {
                    sendOpenAIError(res, 400, `域名 ${credentialHost} 已废弃，不允许添加凭证`);
                    return;
                }
            } catch {
                // base_url 格式无效，由下游处理
            }

            const success = tm.addCredentialWithData(data, data.filename);
            if (success) {
                sendJson(res, 200, {message: 'Credential added successfully'});
            } else {
                sendOpenAIError(res, 500, 'Failed to save credential');
            }
            return;
        }

        // POST /v1/credentials/delete - 删除凭证
        if (method === 'POST' && pathname === '/v1/credentials/delete') {
            const body = await parseBody(req);
            const data = JSON.parse(body);

            if (data.index === undefined || data.index === null) {
                sendOpenAIError(res, 400, 'index is required');
                return;
            }

            const removedFilename = String(tm.credentials?.[data.index]?.filePath || '').split(/[\\/]/).pop();
            const success = tm.deleteCredential(data.index);
            if (success) {
                if (removedFilename) {
                    try {
                        credentialStore.purgeAccountWindows([removedFilename]);
                    } catch (purgeErr) {
                        logger.warn(`[CodeBuddy] 清理已删除账号的窗口残留失败: ${purgeErr.message}`);
                    }
                }
                sendJson(res, 200, {message: `Credential #${data.index + 1} deleted successfully`});
            } else {
                sendOpenAIError(res, 400, 'Invalid index or failed to delete credential');
            }
            return;
        }

        sendOpenAIError(res, 404, 'Credential endpoint not found');
    } catch (error) {
        logger.error('Credential management error:', error);
        sendOpenAIError(res, upstreamErrorStatus(error), error.message || 'Internal server error');
    }
}

/**
 * 处理根路径 - 服务信息
 */
function handleRoot(req, res) {
    const tm = credentialStore.getTokenManager();
    const info = tm.getCurrentCredentialInfo();
    sendJson(res, 200, {
        name: 'WorkBuddy API Proxy',
        version: '1.0.0',
        modes: ['openai', 'anthropic'],
        authenticated: tm.hasCredentials(),
        currentCredential: info,
        endpoints: {
            openai: {
                chatCompletions: 'POST /codebuddy/v1/chat/completions - OpenAI format',
                responses: 'POST /codebuddy/v1/responses - Responses API',
                responsesCompact: 'POST /codebuddy/v1/responses/compact - Responses Compact API',
                models: 'GET /codebuddy/v1/models - OpenAI format models'
            },
            anthropic: {
                messages: 'POST /codebuddy/anthropic/v1/messages - Claude format',
                countTokens: 'POST /codebuddy/anthropic/v1/messages/count_tokens',
                models: 'GET /codebuddy/anthropic/v1/models - Claude format models'
            },
            credentials: 'GET/POST /codebuddy/v1/credentials - Manage credentials'
        },
        configuration: {
            credsDir: '.codebuddy'
        }
    });
}

/* ==================== WebSocket 端点 ==================== */

/**
 * 处理 CodeBuddy Responses API WebSocket 连接
 * 客户端通过 WS 连接 /codebuddy/v1/responses，发送标准 Responses API WS 协议
 * CodeBuddy 上游使用 OpenAI Chat HTTP，服务端做 WS→HTTP→WS 转换
 * @param {import('ws').WebSocket} clientWs - 客户端 WebSocket 连接
 * @param {http.IncomingMessage} req - 原始 HTTP 请求
 */
export function handleCodebuddyResponsesWS(clientWs, req) {
    // onUsage 在 ws-server 收尾时调用，拿不到 handleRequest 内的局部变量，
    // 用这里记住本次请求选中的站点，积分才能记到正确的分站账上。
    let lastRealm = 'unknown';
    // 同理记住本次请求实际发给上游的模型：上游响应没带 model 时，用量仍要归到正确模型的额度上
    let lastModel = 'unknown';
    // 以及本次请求实际用的账号（凭证文件名），多账号下用量/额度要按号分账
    let lastAccount = '';
    handleWSConnection(clientWs, {
        authenticate: () => true,
        req,
        handleRequest: async function* (payload, authResult, {signal}) {
            // Responses → Chat Completions 转换（先转换以获得模型名，用于按模型冷却判定）
            const mappedModel = mapCodebuddyModelName(payload.model);
            lastModel = mappedModel || 'unknown';
            const chatReq = responsesRequestToChat({...payload, model: mappedModel});

            // 从原始 WS payload 提取会话键，用于上游 prompt_cache_key
            const sessionKey = extractConversationKey(req, payload);
            // WS 完全绕过 routeCodebuddyRequest，作用域必须在这里手动传：
            // 只改 HTTP 那四个调用点会让受限 Key 通过 WS 通道越权。
            chatReq.messages = injectBehaviorRules(chatReq.messages);
            chatReq.stream = true;

            // 选号 + 上游调用；失败时同请求内换号重试。
            // WS 的安全边界比 HTTP 更晚：到这里还没有向客户端发过任何事件帧，
            // 所以换号同样对客户端透明。一旦下面的 for-await 开始 yield，就不能再换了。
            let response;
            let credIndex = -1;
            try {
                const outcome = await requestWithFailover({
                    req,
                    model: mappedModel,
                    onFailure: (error, idx, m) => handleUpstreamRateLimit(error, idx, m),
                    send: (credential, meta) => {
                        if (meta?.model && meta.model !== chatReq.model) {
                            chatReq.model = meta.model;
                            lastModel = meta.model;
                        }
                        return createChatCompletions(chatReq, {
                            credential,
                            conversationId: req.headers['x-conversation-id'],
                            sessionKey,
                            conversationRequestId: req.headers['x-conversation-request-id'],
                            conversationMessageId: req.headers['x-conversation-message-id'],
                            requestId: req.headers['x-request-id']
                        });
                    }
                });
                response = outcome.response;
                credIndex = outcome.credIndex;
                lastRealm = realmKeyOf(outcome.credential);
                lastAccount = accountKeyOfCredIndex(credIndex);
                lastModel = outcome.meta?.model || lastModel;
            } catch (err) {
                throw Object.assign(err instanceof Error ? err : new Error(String(err)), {
                    name: 'ResponsesWSError',
                    event: {
                        type: 'error',
                        error: {
                            message: `Upstream error: ${err?.status || 'unknown'}`,
                            code: 'upstream_error',
                            ...(buildGatewayHint(err, mappedModel)
                                ? {gateway_hint: buildGatewayHint(err, mappedModel)}
                                : {})
                        }
                    }
                });
            }

            // 将 Chat SSE 流转换为 Responses WS 事件
            const streamState = createResponsesStreamState();
            let buffer = Buffer.alloc(0);
            let sawUpstreamErrorFrame = false;
            let receivedAnyDelta = false;
            let upstreamErrorFrame = null;
            let streamError = null;
            let streamQuota = null;
            // 是否把上游流完整读完：被外部 return() 提前终止（客户端关闭）时为 false，
            // 此时不能记成功——那是 client-abort 语义
            let streamCompleted = false;

            try {
                for await (const chunk of response.body) {
                    if (signal?.aborted) break;
                    buffer = Buffer.concat([buffer, chunk]);
                    let start = 0;
                    let newLineIndex;
                    while ((newLineIndex = buffer.indexOf(10, start)) !== -1) {
                        const line = buffer.toString('utf8', start, newLineIndex).trim();
                        start = newLineIndex + 1;
                        if (!line || line.startsWith(':') || !line.startsWith('data: ')) continue;
                        const raw = line.slice(6).trim();
                        if (raw === '[DONE]') continue;

                        let data;
                        try { data = JSON.parse(raw); } catch { continue; }

                        // 上游业务错误帧（可能伪装成正常结束）
                        if (data.error) {
                            sawUpstreamErrorFrame = true;
                            upstreamErrorFrame = data.error;
                        }
                        if (data.choices?.[0] || data.usage) receivedAnyDelta = true;
                        if (data.usage?.quota && typeof data.usage.quota === 'object') streamQuota = data.usage.quota;

                        const events = chatChunkToResponsesEvents(data, streamState);
                        for (const ev of events) {
                            yield {type: ev.event, data: ev.data};
                        }
                    }
                    if (start > 0) buffer = buffer.subarray(start);
                }
                streamCompleted = !signal?.aborted;
            } catch (err) {
                streamError = err;
                throw err;
            } finally {
                // 成功判定延后到流真正迭代结束（而非拿到 200 响应头就记成功）。
                // 被外部提前终止（客户端关 WS / signal.aborted）时不算成功，按 client-abort 处理。
                accountStreamOutcome({
                    credIndex,
                    model: lastModel,
                    error: streamError,
                    aborted: !streamCompleted,
                    sawUpstreamErrorFrame,
                    receivedAnyDelta,
                    errorFrame: upstreamErrorFrame
                });
                recordQuotaWindow(lastRealm, lastModel, streamQuota, lastAccount);
            }
        },
        onUsage: (inputTokens, outputTokens, cacheHitTokens, model, opts = {}) => {
            const credit = Number(opts.credit) || 0;
            credentialStore.incrementApiCallCount();
            credentialStore.incrementTokenUsage(inputTokens, outputTokens, cacheHitTokens);
            credentialStore.incrementCreditUsage(credit);
            credentialStore.recordDailyUsage(inputTokens, outputTokens, cacheHitTokens, credit, lastRealm, model || lastModel, lastAccount);
        }
    });
}

/**
 * 主路由处理函数
 */
export async function routeCodebuddyRequest(req, res) {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const pathname = url.pathname;
    const method = req.method;

    // ========== 凭证管理端点（两个模式共用）==========
    if (pathname.startsWith('/codebuddy/v1/credentials')) {
        return handleCredentials(req, res, method, pathname.replace('/codebuddy', ''));
    }

    // ========== Anthropic 模式（Claude 格式）==========
    if (pathname.startsWith('/codebuddy/anthropic')) {
        const anthropicPath = pathname.replace('/codebuddy/anthropic', '');

        if (anthropicPath === '/v1/messages' && method === 'POST') {
            return handleAnthropicMessages(req, res);
        }

        if (anthropicPath === '/v1/messages/count_tokens' && method === 'POST') {
            return handleAnthropicCountTokens(req, res);
        }

        if (anthropicPath === '/v1/models' && method === 'GET') {
            return handleAnthropicModels(req, res);
        }

        // Anthropic 模式的根路径
        if (anthropicPath === '' || anthropicPath === '/') {
            sendJson(res, 200, {
                name: 'WorkBuddy API Proxy - Anthropic Mode',
                version: '1.0.0',
                endpoints: {
                    messages: 'POST /codebuddy/anthropic/v1/messages',
                    countTokens: 'POST /codebuddy/anthropic/v1/messages/count_tokens',
                    models: 'GET /codebuddy/anthropic/v1/models'
                }
            });
            return;
        }

        sendAnthropicError(res, 404, 'Endpoint not found');
        return;
    }

    // ========== OpenAI 模式（默认）==========
    // 注意：所有非 anthropic 路径都走 OpenAI 模式

    if (pathname === '/codebuddy/v1/chat/completions' && method === 'POST') {
        return handleOpenAIChatCompletions(req, res);
    }

    if (pathname === '/codebuddy/v1/responses/compact' && method === 'POST') {
        return handleResponsesCompact(req, res);
    }

    if (pathname === '/codebuddy/v1/responses' && method === 'POST') {
        return handleResponsesAPI(req, res);
    }

    if (pathname === '/codebuddy/v1/models' && method === 'GET') {
        return handleOpenAIModels(req, res);
    }

    // OpenAI 模式的根路径
    if (pathname === '/codebuddy' || pathname === '/codebuddy/' || pathname === '/codebuddy/v1' || pathname === '/codebuddy/v1/') {
        return handleRoot(req, res);
    }

    // 未匹配到任何路由
    sendOpenAIError(res, 404, 'Endpoint not found');
}
