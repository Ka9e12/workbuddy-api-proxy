/**
 * CodeBuddy 国际站每日签到
 *
 * 国际站（www.workbuddy.ai / www.codebuddy.ai）的每日奖励只有签到领积分：
 * 1. POST /billing/meter/checkin-activity-status 探测活动是否开放、今日是否已领
 * 2. POST /v2/billing/meter/daily-checkin 领取每日奖励（仅活动开放且今日未领时）
 *
 * 不代报活跃（/v2/report、/v2/chat/completions、/console/as/conversations/ 均不调用），
 * 连登天数与当日活跃计数维持原样。活动未开放是正常状态。
 * 国内站逻辑仍在 billing.js，本模块只处理国际站。
 * @module services/codebuddy/billing-intl
 */

import {request, readBody} from '../../utils/http-client.js';

const CLIENT_VERSION = '5.5.2';
const CLI_VERSION = '2.137.1';
const API_UA = `WorkBuddy/${CLIENT_VERSION} WorkBuddy AI/${CLIENT_VERSION} CLI/${CLI_VERSION}`;
const DEFAULT_ORIGIN = 'https://www.workbuddy.ai';

const STATUS_PATH = '/billing/meter/checkin-activity-status';
const CLAIM_PATH = '/v2/billing/meter/daily-checkin';

/**
 * 国际站账号风控（11140 / request illegal）或渠道指纹拦截（11-128）。
 * 命中后立即停止该账号的后续请求，不重试。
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

function checkRisk(statusCode, payload, text) {
    if (isUnapprovedChannel(statusCode, payload || text)) {
        throw new IntlRiskError('channel', `WorkBuddy 国际版渠道指纹拦截（HTTP ${statusCode} / 11-128）`);
    }
    if (isAccountRestricted(statusCode, payload || text)) {
        throw new IntlRiskError('restricted', `WorkBuddy 国际版账号受限（HTTP ${statusCode} / 11140）`);
    }
}

/**
 * 把上游错误码翻译成可读说明
 */
export function claimLabel(code, msg) {
    const mapping = {
        41000: '活动未开始或已结束',
        40901: '任务暂不可领取',
        401: '登录状态失效，请重新登录',
        40100: '登录状态失效，请重新登录',
        11140: '账号受限，请检查账号状态'
    };
    return mapping[code] || msg || `code=${code}`;
}

/**
 * 签到/活跃接口请求头（官方国际版客户端 5.5.2 形状）
 */
export function intlApiHeaders(credential, uidOverride) {
    const uid = uidOverride || resolveUid(credential);
    const headers = {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${credential.bearer_token}`,
        'User-Agent': API_UA,
        'X-IDE-Type': 'WorkBuddy',
        'X-IDE-Name': 'WorkBuddy AI',
        'X-IDE-Version': CLIENT_VERSION,
        'X-Product': 'WorkBuddy AI'
    };
    if (uid) headers['X-User-Id'] = uid;
    return headers;
}

async function postJson(url, headers, body, timeout, retries = 3) {
    let last = null;
    for (let attempt = 1; attempt <= retries; attempt++) {
        try {
            const response = await request(url, {
                method: 'POST',
                headers,
                body: JSON.stringify(body === undefined || body === null ? {} : body),
                timeout
            });
            const text = await readBody(response.body, timeout);
            let json = null;
            try {
                json = JSON.parse(text);
            } catch {
                json = null;
            }
            if (response.status >= 500 && response.status < 600 && attempt < retries) {
                last = new Error(`HTTP ${response.status}`);
                await sleep(1000 * attempt);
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
 * 探测国际站签到活动状态
 * 返回 {available, active, checked, note, data}
 */
export async function detectIntlActivity(credential) {
    const origin = intlOriginFor(credential);
    const headers = intlApiHeaders(credential);
    const res = await postJson(origin + STATUS_PATH, headers, {}, 25000);
    checkRisk(res.status, res.json, res.text);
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
    const res = await postJson(origin + CLAIM_PATH, intlApiHeaders(credential), {}, 25000);
    checkRisk(res.status, res.json, res.text);
    const payload = res.json && typeof res.json === 'object' ? res.json : {};
    const message = firstText(payload.msg, payload.message);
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
    return {active: status.active, checked: status.checked, streakDays: 0, dailyCredit: 0};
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
    }

    out.checked = claimOk;
    out.claimOk = claimOk;
    out.message = claimMsg;
    out.dailyCredit = dailyCredit;
    return out;
}
