/**
 * CodeBuddy 国际站每日签到与每日活跃奖励
 *
 * 国际站（www.workbuddy.ai / www.codebuddy.ai）的每日奖励是一条活跃任务链：
 * 1. POST /billing/meter/checkin-activity-status 探测活动是否开放、今日是否已领
 * 2. POST /v2/billing/meter/daily-checkin 领取每日奖励（仅活动开放且今日未领时）
 * 3. POST /v2/report 上报 chat_request_send 事件（点亮成长中心连登）
 * 4. POST /v2/chat/completions 最小流式对话（保活）
 * 5. POST /console/as/conversations/ 网页通道建会话（上游「当日活跃」计数只认这一发）
 *
 * 活动未开放是正常状态；签到成功 ≠ 活跃成功，分开报告，活跃失败不把签到判失败。
 * 国内站逻辑仍在 billing.js，本模块只处理国际站。
 * @module services/codebuddy/billing-intl
 */

import {randomUUID} from 'crypto';
import {request, readBody} from '../../utils/http-client.js';

const CLIENT_VERSION = '5.5.2';
const CLI_VERSION = '2.137.1';
const API_UA = `WorkBuddy/${CLIENT_VERSION} WorkBuddy AI/${CLIENT_VERSION} CLI/${CLI_VERSION}`;
const CHAT_IDE_VERSION = '5.8.4';
const CHAT_UA = 'WorkBuddy/5.8.4 workbuddy-ai/5.8.4 CLI/2.161.0';
const WEB_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36';
const SYSTEM_PROMPT = 'You are a helpful assistant.';
const DEFAULT_MODELS = ['deepseek-v4.1-flash', 'hy3', 'hy4-preview', 'hy4-preview-f'];
const DEFAULT_ORIGIN = 'https://www.workbuddy.ai';

const STATUS_PATH = '/billing/meter/checkin-activity-status';
const CLAIM_PATH = '/v2/billing/meter/daily-checkin';
const REPORT_PATH = '/v2/report';
const STREAK_PATH = '/activity/growth/streak';
const CHAT_PATH = '/v2/chat/completions';
const WEB_CONVERSATIONS_PATH = '/console/as/conversations/';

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

function intlModelChain() {
    const fromEnv = String(process.env.WORKBUDDY_INTL_MODELS || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    return fromEnv.length ? fromEnv : [...DEFAULT_MODELS];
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

/**
 * 对话链路请求头 —— 对齐国际版客户端 5.8.4 的会话头族与链路头族（渠道校验 11-128 的判据）。
 * 会话/消息 id 每次请求现生成，不发 X-Session-ID。
 */
export function intlChatHeaders(credential, origin, uidOverride) {
    const uid = uidOverride || resolveUid(credential);
    const conversationId = randomUUID();
    const requestId = randomUUID().replace(/-/g, '');
    const messageId = randomUUID().replace(/-/g, '');
    const traceId = randomUUID().replace(/-/g, '');
    const spanId = traceId.slice(0, 16);
    let host = 'www.workbuddy.ai';
    try {
        host = new URL(origin).host;
    } catch {
        // 保留默认
    }
    const headers = {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        'User-Agent': CHAT_UA,
        'X-IDE-Type': 'WorkBuddy',
        'X-IDE-Name': 'WorkBuddy',
        'X-IDE-Version': CHAT_IDE_VERSION,
        'X-Product': 'SaaS',
        'X-Agent-Intent': 'craft',
        'X-Agent-Purpose': 'conversation',
        'X-Agent-Type': 'main',
        'X-Private-Data': 'true',
        'X-Conversation-ID': conversationId,
        'X-Conversation-Request-ID': requestId,
        'X-Root-Request-ID': requestId,
        'X-Conversation-Message-ID': messageId,
        'X-Request-ID': messageId,
        'X-Trace-ID': traceId,
        traceparent: `00-${traceId}-${spanId}-01`,
        b3: `${traceId}-${spanId}-1`,
        'X-B3-TraceId': traceId,
        'X-B3-SpanId': spanId,
        'X-B3-Sampled': '1',
        'Accept-Language': 'en-US',
        'X-Requested-With': 'XMLHttpRequest',
        'X-CodeBuddy-Request': '1',
        Origin: origin,
        Referer: origin + '/',
        'X-Domain': host,
        Authorization: `Bearer ${credential.bearer_token}`
    };
    if (uid) headers['X-User-Id'] = uid;
    return headers;
}

/**
 * 活跃上报事件（chat_request_send，官方客户端同形状；userId 必填，缺了会被静默丢弃）
 */
export function buildReportEvent(uid) {
    const now = Date.now();
    const conversationId = 'wbintl-' + randomUUID().replace(/-/g, '');
    return {
        eventCode: 'chat_request_send',
        timestamp: now,
        reportDelay: 0,
        mode: 'craft',
        conversationId,
        requestId: conversationId,
        inputLength: 12,
        requestModelId: 'deepseek-v4.1-flash',
        requestModelName: 'DeepSeek V4.1 Flash',
        isPlan: false,
        isAutoExecuteTerminal: false,
        isAutoModify: false,
        codebaseEnable: false,
        maxToken: 0,
        maxSteps: 0,
        temperature: 0,
        maxRetries: 0,
        mentionContexts: [],
        knowledgeId: [],
        knowledgeName: [],
        codebaseId: '',
        mentionContextCount: 0,
        command: '',
        expertId: '',
        recommendId: '',
        skillId: '',
        skillCount: 0,
        totalCount: 0,
        fileUri: '',
        presentAt: now,
        traceId: '',
        rootRequestId: conversationId,
        parentConversationId: conversationId,
        agentName: 'default',
        agentType: 'conversation',
        userId: uid
    };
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

async function getJson(url, headers, timeout) {
    const response = await request(url, {method: 'GET', headers, timeout});
    const text = await readBody(response.body, timeout);
    let json = null;
    try {
        json = JSON.parse(text);
    } catch {
        json = null;
    }
    return {status: response.status, text, json};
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
 * 发一条活跃上报（点亮成长中心连登）并回读天数；失败不阻断签到
 */
export async function reportIntlActivity(credential) {
    const uid = resolveUid(credential);
    if (!uid) return {ok: false, note: '缺少账号 uid，无法上报活跃'};
    const origin = intlOriginFor(credential);
    const headers = intlApiHeaders(credential, uid);
    const res = await postJson(origin + REPORT_PATH, headers, [buildReportEvent(uid)], 25000);
    checkRisk(res.status, res.json, res.text);
    const payload = res.json && typeof res.json === 'object' ? res.json : {};
    if (res.status !== 200 || !payload || payload.code !== 0) {
        return {
            ok: false,
            note: `上报未确认: HTTP ${res.status} code=${payload ? payload.code : undefined}`
        };
    }
    try {
        const streak = await getJson(origin + STREAK_PATH, headers, 20000);
        checkRisk(streak.status, streak.json, streak.text);
        const sp = streak.json && typeof streak.json === 'object' ? streak.json : {};
        if (streak.status !== 200 || sp.code !== 0) {
            return {
                ok: false,
                note: `上报请求已接受但回读失败: HTTP ${streak.status} code=${sp ? sp.code : undefined}`
            };
        }
        const days = sp.data && sp.data.streak ? sp.data.streak.days : undefined;
        if (typeof days !== 'number' || Number.isNaN(days)) {
            return {ok: false, note: '上报请求已接受但回读失败: 缺少有效 days'};
        }
        return {ok: true, note: `活跃上报成功，连登 ${Math.trunc(days)} 天`, days};
    } catch (err) {
        if (err instanceof IntlRiskError) throw err;
        return {ok: false, note: `上报请求已接受但回读失败: ${err.message}`};
    }
}

/**
 * 发一次最小流式对话，维持账号「有调用」；逐个尝试免费模型
 */
export async function keepaliveIntl(credential) {
    const origin = intlOriginFor(credential);
    const uid = resolveUid(credential);
    let last = '';
    for (const model of intlModelChain()) {
        const body = {
            model,
            stream: true,
            max_tokens: 16,
            messages: [
                {role: 'system', content: SYSTEM_PROMPT},
                {role: 'user', content: 'hi'}
            ]
        };
        try {
            const response = await request(origin + CHAT_PATH, {
                method: 'POST',
                headers: intlChatHeaders(credential, origin, uid),
                body: JSON.stringify(body),
                timeout: 60000
            });
            if (response.status === 200) {
                // 只要拿到 200 就算保活成功，不等待流结束，直接释放连接
                try {
                    if (response.body && typeof response.body.destroy === 'function') response.body.destroy();
                } catch {
                    // 忽略释放异常
                }
                try {
                    if (response.request && typeof response.request.destroy === 'function') response.request.destroy();
                } catch {
                    // 忽略释放异常
                }
                return {ok: true, model};
            }
            let text = '';
            try {
                text = await readBody(response.body, 60000);
            } catch {
                // 忽略读取异常
            }
            let payload = null;
            try {
                payload = JSON.parse(text);
            } catch {
                payload = null;
            }
            checkRisk(response.status, payload, text);
            if (response.status === 403) last = 'HTTP 403（模型无权限，非账号风控）';
            else last = `HTTP ${response.status}`;
        } catch (err) {
            if (err instanceof IntlRiskError) throw err;
            last = err.message;
        }
    }
    return {ok: false, note: last || '未知错误'};
}

/**
 * 网页通道建一个带 prompt 的真实会话（上游「当日活跃」计数只认这一发）
 */
export async function createWebConversationIntl(credential) {
    const uid = resolveUid(credential);
    if (!uid) return {ok: false, note: '缺少账号 uid，无法建网页会话'};
    const origin = intlOriginFor(credential);
    const headers = {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/plain, */*',
        'User-Agent': WEB_UA,
        Origin: origin,
        Referer: origin + '/app',
        Authorization: `Bearer ${credential.bearer_token}`,
        'X-User-Id': uid
    };
    let last = '';
    for (const model of intlModelChain()) {
        const body = {
            prompt: 'Hi',
            model,
            conversationOrigin: 'workbuddy-app',
            plugins: [{name: 'weixinpay', marketplace: 'codebuddy-builtin'}]
        };
        try {
            const res = await postJson(origin + WEB_CONVERSATIONS_PATH, headers, body, 40000);
            checkRisk(res.status, res.json, res.text);
            const payload = res.json && typeof res.json === 'object' ? res.json : {};
            const data = payload.data && typeof payload.data === 'object' ? payload.data : {};
            const code = payload.code;
            if (
                res.status === 200 &&
                (code === 0 || code === undefined || code === null) &&
                (data.id || data.conversationId)
            ) {
                return {ok: true, note: '网页会话已创建', model};
            }
            last = `HTTP ${res.status} code=${code}`;
        } catch (err) {
            if (err instanceof IntlRiskError) throw err;
            last = err.message;
        }
    }
    return {ok: false, note: last || '网页会话创建失败（模型链全部未建成）'};
}

/**
 * 查询国际站签到状态（供面板展示）
 */
export async function queryIntlCheckinStatus(credential) {
    const status = await detectIntlActivity(credential);
    return {active: status.active, checked: status.checked, streakDays: 0, dailyCredit: 0};
}

/**
 * 执行国际站每日签到 + 每日活跃奖励
 * @returns {Promise<{checked:boolean, message:string, dailyCredit:number, activityDone:boolean, activity:Object, risk?:string}>}
 */
export async function performIntlDaily(credential, options = {}) {
    const skipActivity = options.skipActivity === true;
    const out = {
        checked: false,
        claimOk: false,
        message: '',
        dailyCredit: 0,
        activityDone: false,
        activity: {report: null, keepalive: null, web: null}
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

    let risk = null;
    const activity = {report: null, keepalive: null, web: null};
    const runStep = async (name, fn) => {
        if (risk) return;
        try {
            activity[name] = await fn();
        } catch (err) {
            if (err instanceof IntlRiskError) {
                risk = err.kind;
                activity[name] = {ok: false, note: err.message};
            } else {
                activity[name] = {ok: false, note: err.message};
            }
        }
    };

    if (!skipActivity) {
        await runStep('report', () => reportIntlActivity(credential));
        await runStep('keepalive', () => keepaliveIntl(credential));
        await runStep('web', () => createWebConversationIntl(credential));
    }

    const reportOk = activity.report?.ok === true;
    const keepaliveOk = activity.keepalive?.ok === true;
    const webOk = activity.web?.ok === true;
    const activityDone = skipActivity ? true : reportOk || webOk;
    const okParts = [];
    if (reportOk) okParts.push(activity.report.note);
    if (keepaliveOk) okParts.push(`保活成功（${activity.keepalive.model}）`);
    if (webOk) okParts.push('网页会话已创建');
    const failNotes = [activity.report, activity.keepalive, activity.web]
        .filter((item) => item && !item.ok)
        .map((item) => item.note)
        .filter(Boolean);

    let message;
    if (claimOk) {
        message = claimMsg;
        if (skipActivity) message += '；今日活跃已完成，跳过';
        else if (okParts.length) message += '；活跃链路已更新（' + okParts.join('、') + '）';
        if (failNotes.length) message += '；部分活跃失败：' + failNotes[0];
    } else if (okParts.length) {
        message = `${claimMsg}；活跃链路已更新（${okParts.join('、')}），未调用每日签到`;
    } else if (skipActivity) {
        message = `${claimMsg}；今日活跃已完成，跳过`;
    } else {
        message = `${claimMsg}；活跃链路失败：${failNotes[0] || '未知原因'}`;
    }

    // checked 只代表每日签到/奖励是否已确认领取；活跃链路单独用 activityDone 表示，
    // 避免「活跃已更新但没领到签到奖励」被面板误标成已签到。
    out.checked = claimOk;
    out.claimOk = claimOk;
    out.message = message;
    out.dailyCredit = dailyCredit;
    out.activityDone = activityDone;
    out.activity = activity;
    if (risk) out.risk = risk;
    return out;
}
