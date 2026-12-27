/**
 * CodeBuddy 国际站每日签到
 *
 * 国际站（www.workbuddy.ai / www.codebuddy.ai）的每日奖励只有签到领积分：
 * 1. POST /v2/billing/meter/checkin-activity-status 探测活动是否开放、今日是否已领
 * 2. POST /v2/billing/meter/daily-checkin 领取每日奖励（仅活动开放且今日未领时）
 * 3. 领取成功后再查一次状态确认（跟进查询失败不影响成功结果）
 *
 * 不代报活跃（/v2/report、/v2/chat/completions、/console/as/conversations/ 均不调用），
 * 连登天数与当日活跃计数维持原样。活动未开放是正常状态。
 * 国内站逻辑仍在 billing.js，本模块只处理国际站。
 *
 * 请求形状参考开源实现（byteat/workbuddy-global-checkin 的抓包对齐 headers、
 * L0NE-6/WorkBuddy-Daily 的版本策略）：对齐官方桌面端 5.8.x 的请求头与 /v2 路径。
 * 注意：签到 11140（"This check-in was blocked for security reasons"）是签到动作
 * 专属的服务端安全风控，官方客户端同样会被拦，不能当成账号级封锁去硬禁用账号。
 * @module services/codebuddy/billing-intl
 */

import {request, readBody} from '../../utils/http-client.js';
import logger from '../../utils/logger.js';
import {resolveProxyForCredential} from './account-proxy.js';

// 国际站（WorkBuddy AI）客户端版本：与国内 CodeBuddy CLI 是两套身份，不能共用 CODEBUDDY_CLI_VERSION。
// 默认值对齐开源项目抓到的官方桌面端版本（byteat/workbuddy-global-checkin 使用的 WorkBuddy/5.8.3），
// 旧夹具里的 5.5.2 已被多个项目证实容易被当成异常旧客户端；
// 实际部署应通过环境变量或凭证字段对齐本机官方客户端版本。
export const DEFAULT_INTL_CLIENT_VERSION = '5.8.3';
export const DEFAULT_INTL_CLI_VERSION = '2.137.1';
const DEFAULT_ORIGIN = 'https://www.workbuddy.ai';

/**
 * 解析国际站桌面/网页客户端版本（WorkBuddy/X-IDE-Version）
 * 优先级：凭证 intl_client_version/client_version → 环境变量 CODEBUDDY_INTL_CLIENT_VERSION → 默认值
 * @returns {string}
 */
export function resolveIntlClientVersion(credential) {
    const fromCred = String(credential?.intl_client_version || credential?.client_version || '').trim();
    if (fromCred) return fromCred;
    const fromEnv = String(process.env.CODEBUDDY_INTL_CLIENT_VERSION || '').trim();
    if (fromEnv) return fromEnv;
    return DEFAULT_INTL_CLIENT_VERSION;
}

/**
 * 解析国际站内置 CLI 版本（User-Agent 里的 CLI/x.y.z）
 * 优先级：凭证 intl_cli_version → 环境变量 CODEBUDDY_INTL_CLI_VERSION → 默认夹具值
 * @returns {string}
 */
export function resolveIntlCliVersion(credential) {
    const fromCred = String(credential?.intl_cli_version || '').trim();
    if (fromCred) return fromCred;
    const fromEnv = String(process.env.CODEBUDDY_INTL_CLI_VERSION || '').trim();
    if (fromEnv) return fromEnv;
    return DEFAULT_INTL_CLI_VERSION;
}

/**
 * 组装国际站 API User-Agent（每次请求按当前配置解析，避免模块加载时固化）
 * @returns {string}
 */
export function buildIntlApiUserAgent(credential) {
    const clientVersion = resolveIntlClientVersion(credential);
    // 官方桌面端签到请求只带 WorkBuddy/x.y.z（byteat 抓包对齐）；旧的三段式
    // "WorkBuddy AI/x.y.z CLI/x.y.z" 是 5.5.2 夹具形状，容易被识别为旧客户端。
    return `WorkBuddy/${clientVersion}`;
}

const STATUS_PATH = '/v2/billing/meter/checkin-activity-status';
// 旧版接口没迁移 /v2 前缀时回退；404 不算风险
const LEGACY_STATUS_PATH = '/billing/meter/checkin-activity-status';
const CLAIM_PATH = '/v2/billing/meter/daily-checkin';

/**
 * 国际站账号风控（11140 / request illegal）或渠道指纹拦截（11-128）。
 * kind='checkin-blocked' 是每日签到动作专属的安全风控，账号本身仍可用：
 * 只中止本次签到，绝不能据此把账号硬禁用。
 */
export class IntlRiskError extends Error {
    constructor(kind, message) {
        super(message);
        this.name = 'IntlRiskError';
        this.kind = kind;
    }
}

/**
 * 判断凭证是否为国际站（codebuddy.ai / workbuddy.ai）
 */
export function isIntl(credential) {
    const domain = String(credential?.domain || '').toLowerCase();
    const baseUrl = String(credential?.base_url || '').toLowerCase();
    return (
        domain.includes('codebuddy.ai') ||
        domain.includes('workbuddy.ai') ||
        baseUrl.includes('codebuddy.ai') ||
        baseUrl.includes('workbuddy.ai')
    );
}

/**
 * 国际站接口 origin：优先用凭证自己的 base_url（国际站可能是 www.codebuddy.ai 或
 * www.workbuddy.ai），其次用 domain，都没有才落到默认值。
 */
export function intlOriginFor(credential) {
    const baseUrl = String(credential?.base_url || '').trim();
    if (baseUrl) {
        try {
            return new URL(baseUrl).origin;
        } catch {
            // 落到 domain / 默认值
        }
    }
    const domain = String(credential?.domain || '').trim();
    if (domain) {
        try {
            return new URL('https://' + domain).origin;
        } catch {
            // 落到默认值
        }
    }
    return DEFAULT_ORIGIN;
}

/**
 * 从 JWT 的 sub 取账号标识；取不到返回空串
 */
export function uidFromToken(token) {
    try {
        const parts = String(token || '').split('.');
        if (parts.length < 2) return '';
        const payload = parts[1].replace(/-/g, '+').replace(/_/g, '/');
        const json = JSON.parse(Buffer.from(payload, 'base64').toString('utf8'));
        return json && json.sub ? String(json.sub) : '';
    } catch {
        return '';
    }
}

function resolveUid(credential) {
    if (credential?.user_id) return String(credential.user_id);
    return uidFromToken(credential?.bearer_token);
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function firstText(...values) {
    for (const value of values) {
        if (typeof value === 'string' && value.trim()) return value.trim();
        if (typeof value === 'number') return String(value);
    }
    return '';
}

function payloadBlob(payloadOrText) {
    if (typeof payloadOrText === 'string') return payloadOrText.toLowerCase();
    try {
        return JSON.stringify(payloadOrText ?? '').toLowerCase();
    } catch {
        return String(payloadOrText ?? '').toLowerCase();
    }
}

/**
 * 国际站账号级风控：11140 / request illegal
 */
export function isAccountRestricted(statusCode, payloadOrText) {
    // 签到专属风控（"This check-in was blocked for security reasons"）只拦签到动作，
    // 不是账号级封锁；账号仍能正常对话，不能据此硬禁用。
    if (isCheckinBlocked(statusCode, payloadOrText)) return false;
    const payload = payloadOrText && typeof payloadOrText === 'object' ? payloadOrText : null;
    const code = payload ? payload.code : undefined;
    if (code === 11140 || code === '11140') return true;
    if (Number(statusCode || 0) !== 403) return false;
    const blob = payloadBlob(payloadOrText);
    return ['11140', 'account restricted', 'request illegal', '账号受限', '账号被限制', '账户受限']
        .some((marker) => blob.includes(marker));
}

/**
 * 国际站渠道指纹拦截（11-128）：不等同于账号风控或 Token 过期
 */
export function isUnapprovedChannel(statusCode, payloadOrText) {
    const payload = payloadOrText && typeof payloadOrText === 'object' ? payloadOrText : null;
    const code = payload ? payload.code : undefined;
    if (code === '11-128') return true;
    const blob = payloadBlob(payloadOrText);
    return ['11-128', 'unapproved channel', 'illegal api invocation from an unapproved channel', '渠道限制']
        .some((marker) => blob.includes(marker));
}

/**
 * 每日签到专属的安全风控（"This check-in was blocked for security reasons"）。
 * 上游只拦截签到动作，账号本身仍可对话；它不是账号级封锁，不能据此硬禁用账号。
 */
export function isCheckinBlocked(statusCode, payloadOrText) {
    const blob = payloadBlob(payloadOrText);
    if (!blob) return false;
    return ['check-in was blocked', 'checkin was blocked', 'check-in blocked', 'checkin blocked', '签到被安全风控拦截', '签到被拦截']
        .some((marker) => blob.includes(marker));
}

function checkRisk(statusCode, payload, text) {
    const source = payload ?? text;
    if (isUnapprovedChannel(statusCode, source)) {
        throw new IntlRiskError('channel', `WorkBuddy 国际版渠道指纹拦截（HTTP ${statusCode} / 11-128）`);
    }
    // 先识别签到专属风控：上游对 daily-checkin 返回 400/11140 且文案为
    // "This check-in was blocked for security reasons"，这不是账号级封锁，
    // 只应作为本次签到失败提示，绝不能联动 markAccountRestricted 硬禁用。
    if (isCheckinBlocked(statusCode, source)) {
        throw new IntlRiskError('checkin-blocked', `今日签到被上游安全风控拦截（HTTP ${statusCode} / 11140，账号仍可用，可稍后再试）`);
    }
    if (isAccountRestricted(statusCode, source)) {
        throw new IntlRiskError('restricted', `WorkBuddy 国际版账号受限（HTTP ${statusCode} / 11140）`);
    }
}

/**
 * 把上游错误码翻译成可读说明
 */
export function claimLabel(code, msg) {
    const mapping = {
        1001: '今日已领取',
        1002: '当前账号不符合签到资格',
        1003: '签到活动已结束',
        41000: '活动未开始或已结束',
        40901: '任务暂不可领取',
        401: '登录状态失效，请重新登录',
        40100: '登录状态失效，请重新登录',
        11140: '签到暂被安全风控拦截，账号仍可用，请稍后再试'
    };
    return mapping[code] || msg || `code=${code}`;
}

/** 上游业务码：活动结束 / 不符合资格，不属于失败，当日无需重试 */
const SKIP_CODES = new Set([1002, 1003, 40901, 41000]);

/**
 * 签到/活跃接口请求头（官方国际版桌面端形状，参考 byteat/workbuddy-global-checkin 的抓包对齐）
 *
 * 只发公开客户端会发的头；不伪造 X-Device-Token（官方 SDK 私有凭证），
 * 也不发恒定派生的 X-Session-ID（L0NE-6/WorkBuddy-Daily 证实官方请求不带它，恒定值反而是网关特征）。
 */
export function intlApiHeaders(credential, uidOverride) {
    const uid = uidOverride || resolveUid(credential);
    const clientVersion = resolveIntlClientVersion(credential);
    const origin = intlOriginFor(credential);
    let domain = String(credential?.domain || '').trim();
    if (!domain) {
        try {
            domain = new URL(origin).host;
        } catch {
            domain = '';
        }
    }
    const headers = {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${credential.bearer_token}`,
        'User-Agent': buildIntlApiUserAgent(credential),
        'X-Requested-With': 'XMLHttpRequest',
        'X-CodeBuddy-Request': '1',
        'Accept-Language': 'en-US',
        Origin: origin,
        Referer: `${origin}/`,
        'X-Agent-Purpose': 'conversation',
        'X-IDE-Type': 'WorkBuddy',
        'X-IDE-Name': 'WorkBuddy',
        'X-IDE-Version': clientVersion,
        'X-Product': 'WorkBuddy'
    };
    if (uid) headers['X-User-Id'] = uid;
    if (domain) headers['X-Domain'] = domain;
    return headers;
}

async function postJson(url, headers, body, timeout, retries = 3, proxyUrl = undefined) {
    let last = null;
    for (let attempt = 1; attempt <= retries; attempt++) {
        try {
            const response = await request(url, {
                method: 'POST',
                headers,
                body: JSON.stringify(body === undefined || body === null ? {} : body),
                timeout,
                proxyUrl
            });
            const text = await readBody(response.body, timeout);
            let json = null;
            try {
                json = JSON.parse(text);
            } catch {
                json = null;
            }
            // 5xx 与 429/408 属于暂时性失败，退避后重试；4xx 业务错误不重试
            const transient = (response.status >= 500 && response.status < 600) || response.status === 429 || response.status === 408;
            if (transient && attempt < retries) {
                last = new Error(`HTTP ${response.status}`);
                await sleep((response.status === 429 ? 3000 : 1000) * attempt);
                continue;
            }
            return {status: response.status, text, json};
        } catch (err) {
            last = err;
            if (attempt < retries) {
                await sleep(1000 * attempt);
                continue;
            }
        }
    }
    throw new Error(`请求失败: ${last && last.message ? last.message : last}`);
}

/**
 * 国际站接口命中 11140 账号受限时，同步把该账号在凭证管理器里硬禁用。
 * 否则签到/轮询每轮都会再次打到已受限账号（社区经验：持续撞封禁会延长封锁）。
 * 找不到凭证（例如单测临时对象）时静默跳过。
 * 仅处理 kind==='restricted' 的账号级封锁；签到专属风控（kind==='checkin-blocked'）不在此列。
 */
async function markRestrictedIfKnown(credential, err) {
    if (!(err instanceof IntlRiskError) || err.kind !== 'restricted') return;
    try {
        // 延迟导入：credential-store → tenant-token-manager → credits-guard → billing-intl
        // 静态导入会形成 ESM 循环依赖，导致模块初始化顺序报错。
        const {credentialStore} = await import('./credential-store.js');
        const tm = credentialStore.getTokenManager();
        let idx = typeof tm.indexOfCredential === 'function' ? tm.indexOfCredential(credential) : -1;
        if (idx < 0 && Array.isArray(tm.credentials)) {
            // 签到/查询传入的常是凭证 data 的拷贝（或调用方构造的等价对象），
            // 按引用查不到时用 user_id/文件名兜底定位，避免风控标记漏掉。
            const userId = credential?.user_id ? String(credential.user_id) : '';
            const email = credential?.user_info?.email || credential?.email || '';
            const file = credential?.__filename || credential?._filename || credential?.filename || '';
            idx = tm.credentials.findIndex((entry) => {
                const d = entry?.data || {};
                const name = String(entry?.filePath || '').split(/[\\/]/).pop();
                return (userId && String(d.user_id || '') === userId) ||
                    (email && (d.user_info?.email === email || d.email === email)) ||
                    (file && name === file);
            });
        }
        if (idx >= 0 && typeof tm.markAccountRestricted === 'function') {
            tm.markAccountRestricted(idx, err.message);
        }
    } catch {
        // 标记失败不影响签到主流程
    }
}

/**
 * 探测国际站签到活动状态
 * 返回 {available, active, checked, note, data}
 */
export async function detectIntlActivity(credential) {
    const origin = intlOriginFor(credential);
    const headers = intlApiHeaders(credential);
    const proxyUrl = resolveProxyForCredential(credential);
    let res = await postJson(origin + STATUS_PATH, headers, {}, 25000, 3, proxyUrl);
    // 旧版部署尚未迁移 /v2 前缀：/v2 返回 404 时回退旧路径。404 不算风险。
    if (res.status === 404) {
        res = await postJson(origin + LEGACY_STATUS_PATH, headers, {}, 25000, 3, proxyUrl);
    }
    // 探测只查询状态，不联动账号级硬禁用：11140 + check-in blocked 是签到风控，
    // 而非账号封锁，误标会让本可对话的账号被踢出路由。
    try {
        checkRisk(res.status, res.json, res.text);
    } catch (err) {
        if (!(err instanceof IntlRiskError) || err.kind !== 'checkin-blocked') {
            await markRestrictedIfKnown(credential, err);
        }
        throw err;
    }
    const payload = res.json && typeof res.json === 'object' ? res.json : {};
    const data = payload.data && typeof payload.data === 'object' ? payload.data : {};
    const available = res.status === 200 && payload.code === 0;
    const active = Boolean(data.active);
    const checked = Boolean(data.today_checked_in ?? data.todayCheckedIn);
    const msg = firstText(payload.msg, payload.message);
    let note;
    if (!available) note = `活动未开放（${claimLabel(payload.code, msg || `HTTP ${res.status}`)}）`;
    else if (checked) note = '今日已领取';
    else if (active) note = '活动开放，今日未领';
    else note = '活动已关闭';
    return {available, active, checked, note, data};
}

/**
 * 领取每日奖励；重复领取（400/409 + 已签文案）算已完成
 */
export async function claimIntlDaily(credential) {
    const origin = intlOriginFor(credential);
    const res = await postJson(origin + CLAIM_PATH, intlApiHeaders(credential), {}, 25000, 3, resolveProxyForCredential(credential));
    try {
        checkRisk(res.status, res.json, res.text);
    } catch (err) {
        // 签到动作被安全风控拦截（kind='checkin-blocked'）不是账号封锁：不抛错、不硬禁用，
        // 只把本次签到作为失败结果返回。账号级封锁（restricted）仍抛错并联动硬禁用。
        if (err instanceof IntlRiskError && err.kind === 'checkin-blocked') {
            return {ok: false, blocked: true, message: err.message, credit: 0};
        }
        await markRestrictedIfKnown(credential, err);
        throw err;
    }
    const payload = res.json && typeof res.json === 'object' ? res.json : {};
    const message = firstText(payload.msg, payload.message);
    // 业务码语义（参考 Qwitch PR #20）：1001 已是已签（幂等成功）；1002/1003 活动未结束
    // 或不符合资格按跳过处理，不当作失败重试，也不触发账号级封锁。
    if (payload.code === 1001 || payload.code === '1001') {
        return {ok: true, message: '今日已领取', credit: 0, code: 1001};
    }
    if (SKIP_CODES.has(Number(payload.code))) {
        return {ok: false, skipped: true, message: claimLabel(Number(payload.code), message), credit: 0, code: Number(payload.code)};
    }
    if (res.status === 200 && payload.code === 0) {
        const data = payload.data && typeof payload.data === 'object' ? payload.data : {};
        const gained = data.credit ?? data.credits ?? data.reward ?? data.amount;
        const delayed = Boolean(data.credit_delayed ?? data.creditDelayed);
        if (delayed) return {ok: true, message: '领取成功，积分待入账', credit: 0};
        return {
            ok: true,
            message: gained ? `领取成功 +${gained}` : '领取成功（未返回积分数）',
            credit: Number(gained) || 0
        };
    }
    const duplicate =
        message.includes('已签') || message.includes('已领') || message.toLowerCase().includes('already');
    if ((res.status === 400 || res.status === 409) && duplicate) {
        return {ok: true, message: '今日已领取', credit: 0};
    }
    return {ok: false, message: claimLabel(payload.code, message) || `HTTP ${res.status}`, credit: 0};
}

/**
 * 查询国际站签到状态（供面板展示）
 */
export async function queryIntlCheckinStatus(credential) {
    const status = await detectIntlActivity(credential);
    const data = status.data && typeof status.data === 'object' ? status.data : {};
    return {
        active: status.active,
        checked: status.checked,
        streakDays: Number(data.streak_days ?? data.streakDays) || 0,
        dailyCredit: Number(data.daily_credit ?? data.dailyCredit) || 0
    };
}

/**
 * 执行国际站每日签到（只探测 + 领取，不代报活跃）
 * @returns {Promise<{checked:boolean, claimOk:boolean, message:string, dailyCredit:number, risk?:string}>}
 */
export async function performIntlDaily(credential) {
    const out = {
        checked: false,
        claimOk: false,
        message: '',
        dailyCredit: 0
    };

    let status;
    try {
        status = await detectIntlActivity(credential);
    } catch (err) {
        if (err instanceof IntlRiskError) {
            return {...out, message: err.message, risk: err.kind};
        }
        throw err;
    }

    let claimOk = false;
    let claimMsg = '';
    let dailyCredit = 0;
    if (status.available && status.active && !status.checked) {
        try {
            const claim = await claimIntlDaily(credential);
            claimOk = claim.ok;
            claimMsg = claim.message;
            dailyCredit = claim.credit || 0;
            // 签到专属安全风控：只标记本次风险类型，交给调用方展示提示，不影响账号路由
            if (claim.blocked) out.risk = 'checkin-blocked';
            if (claim.skipped) out.risk = 'skipped';
            // 领取成功后再查一次状态确认；跟进查询失败不影响已成功的结果
            if (claimOk) {
                try {
                    const latest = await detectIntlActivity(credential);
                    if (latest.checked) claimMsg = claim.message;
                } catch {
                    /* 确认失败不影响领取成功 */
                }
            }
        } catch (err) {
            if (err instanceof IntlRiskError) {
                return {...out, message: err.message, risk: err.kind};
            }
            claimMsg = err.message;
        }
    } else if (status.checked) {
        claimOk = true;
        claimMsg = '今日已签到';
    } else {
        claimMsg = status.note;
        // 活动未开放/已关闭属于「今日无需再领」的正常状态
        out.risk = 'not-open';
        out.skipped = true;
    }

    out.checked = claimOk;
    out.claimOk = claimOk;
    out.message = claimMsg;
    out.dailyCredit = dailyCredit;
    return out;
}
