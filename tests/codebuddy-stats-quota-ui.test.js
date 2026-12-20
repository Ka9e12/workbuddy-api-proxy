import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

/**
 * 使用统计月预估卡片文案测试
 * 国际站 flash-sg 与国内站 flash 两张汇总卡：展示「本月预估已用 X w tokens · 剩余可用 Y w tokens」，
 * 不再展示「本月预估上限约 ...」。数字必须与进度条同口径（已用 + 剩余 ≈ 上限）。
 */

const html = readFileSync(new URL('../src/templates/codebuddy-admin.html', import.meta.url), 'utf8');
// 取最后一个内联脚本：<head> 里还有首屏主题脚本
const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].at(-1)[1];

function extractFunction(name) {
    const marker = `function ${name}`;
    const start = script.indexOf(marker);
    if (start < 0) throw new Error(`模板里找不到 ${marker}`);
    let depth = 0;
    let seenBrace = false;
    for (let i = start; i < script.length; i++) {
        if (script[i] === '{') {
            depth++;
            seenBrace = true;
        } else if (script[i] === '}') {
            depth--;
            if (seenBrace && depth === 0) return script.slice(start, i + 1);
        }
    }
    throw new Error(`${marker} 没有闭合`);
}

const FN_SOURCE = [
    extractFunction('formatStat'),
    extractFunction('formatWanTokens'),
    extractFunction('sumModelTokens'),
    extractFunction('renderIntlFlashQuota'),
    extractFunction('renderCnFlashQuota'),
    extractFunction('escapeHtml')
].join('\n\n');

const CONST_SOURCE = `
const FLASH_TOKEN_LIMIT = 50000000;
const FLASH_MODEL_NAME = 'deepseek-v4.1-flash';
const FLASH_SG_MODEL_NAME = 'deepseek-v4.1-flash-sg';
const FLASH_SG_FALLBACK_CREDITS_PER_MTOKEN = 2.815;
const FLASH_CN_FALLBACK_CREDITS_PER_MTOKEN = 13.82;
`;

function buildHarness({credentialDisplayMap = {}, quotaWindowsState = null, flashWindowsState = null, modelCooldownsState = {}, intlCreditSummary = null, cnCreditSummary = null} = {}) {
    const elements = {
        intlFlashQuota: {innerHTML: ''},
        cnFlashQuota: {innerHTML: ''}
    };
    const doc = {getElementById(id) { return elements[id] || null; }};
    const api = new Function(
        'document', 'credentialDisplayMap', 'quotaWindowsState', 'flashWindowsState', 'modelCooldownsState', 'intlCreditSummary', 'cnCreditSummary',
        `
        ${CONST_SOURCE}
        ${FN_SOURCE}
        return {formatWanTokens, renderIntlFlashQuota, renderCnFlashQuota};
        `
    )(doc, credentialDisplayMap, quotaWindowsState, flashWindowsState, modelCooldownsState, intlCreditSummary, cnCreditSummary);
    return {api, elements};
}

function monthlySeries(input, output, credit) {
    return {input: [input], output: [output], credit: [credit], calls: [1], cache: [0]};
}

test('formatWanTokens：满 1 亿用亿（两位小数），否则以 w 为单位（保留一位小数）', () => {
    const {api} = buildHarness();
    assert.equal(api.formatWanTokens(109000000), '1.09亿');
    assert.equal(api.formatWanTokens(163000000), '1.63亿');
    assert.equal(api.formatWanTokens(164090000), '1.64亿');
    assert.equal(api.formatWanTokens(100000000), '1.00亿');
    assert.equal(api.formatWanTokens(99990000), '9999.0w');
    assert.equal(api.formatWanTokens(1156400), '115.6w');
    assert.equal(api.formatWanTokens(0), '0.0w');
    assert.equal(api.formatWanTokens(-12345), '0.0w');
});

test('国际站 flash-sg：展示本月预估已用 / 剩余可用w tokens，不再显示预估上限', () => {
    const sg = monthlySeries(107000000, 1156400, 368.17);
    const {api, elements} = buildHarness({
        credentialDisplayMap: {
            'a.json': {name: 'demo-intl-a@example.com', realm: 'intl'},
            'b.json': {name: 'demo-intl-b@example.com', realm: 'intl'}
        },
        quotaWindowsState: {intl: {byAccount: {}}},
        flashWindowsState: {},
        intlCreditSummary: {available: 183.19, accountCount: 2}
    });
    api.renderIntlFlashQuota({[ 'deepseek-v4.1-flash-sg' ]: sg}, '2026-12');
    const out = elements.intlFlashQuota.innerHTML;
    assert.match(out, /本月预估已用 1.08亿 tokens/);
    assert.match(out, /剩余可用 [0-9.]+w tokens/);
    assert.doesNotMatch(out, /本月预估上限/);
    // 上限 = (183.19 + 368.17) / (368.17 / 108156400) ≈ 1.6193 亿 tokens
    const limit = (183.19 + 368.17) / (368.17 / 108156400);
    const remainWan = ((limit - 108156400) / 10000).toFixed(1);
    assert.match(out, new RegExp('剩余可用 ' + remainWan + 'w tokens'));
    // 已用 + 剩余 ≈ 上限（四舍五入到 0.1w）
    const usedMatch = out.match(/本月预估已用 ([0-9.]+)亿/);
    const remainMatch = out.match(/剩余可用 ([0-9.]+)w/);
    assert.ok(Math.abs(Number(usedMatch[1]) * 10000 + Number(remainMatch[1]) - limit / 10000) < 100);
});

test('国内站 flash：展示本月预估已用 / 剩余可用w tokens，不再显示预估上限', () => {
    const flash = monthlySeries(162000000, 1891400, 2311.82);
    const {api, elements} = buildHarness({
        credentialDisplayMap: {'c.json': {name: '13800000000', realm: 'cn'}},
        quotaWindowsState: {intl: {byAccount: {}}},
        flashWindowsState: {},
        cnCreditSummary: {available: 100, accountCount: 1}
    });
    api.renderCnFlashQuota({[ 'deepseek-v4.1-flash' ]: flash}, '2026-12');
    const out = elements.cnFlashQuota.innerHTML;
    assert.match(out, /本月预估已用 1.64亿 tokens/);
    assert.match(out, /剩余可用 [0-9.]+w tokens/);
    assert.doesNotMatch(out, /本月预估上限/);
    const limit = (100 + 2311.82) / (2311.82 / 163891400);
    const remainWan = ((limit - 163891400) / 10000).toFixed(1);
    assert.match(out, new RegExp('剩余可用 ' + remainWan + 'w tokens'));
    const usedMatch = out.match(/本月预估已用 ([0-9.]+)亿/);
    const remainMatch = out.match(/剩余可用 ([0-9.]+)w/);
    assert.ok(Math.abs(Number(usedMatch[1]) * 10000 + Number(remainMatch[1]) - limit / 10000) < 100);
});

test('剩余可用按可用积分比例换算，负数输入归零', () => {
    const flash = monthlySeries(200000000, 0, 100);
    const {api, elements} = buildHarness({
        credentialDisplayMap: {'c.json': {name: '13800000000', realm: 'cn'}},
        quotaWindowsState: {intl: {byAccount: {}}},
        flashWindowsState: {},
        cnCreditSummary: {available: 10, accountCount: 1}
    });
    api.renderCnFlashQuota({[ 'deepseek-v4.1-flash' ]: flash}, '2026-12');
    const out = elements.cnFlashQuota.innerHTML;
    // 可用 10、本月消耗 100：剩余 = 已用 * 10 / 100 = 2000.0w
    assert.match(out, /剩余可用 2000.0w tokens/);
    assert.doesNotMatch(out, /剩余可用 -/);
    assert.equal(api.formatWanTokens(-12345), '0.0w');
});

test('没有可用积分时仍展示等待首次使用，不出现已用 / 剩余文案', () => {
    const {api, elements} = buildHarness({
        credentialDisplayMap: {'c.json': {name: '13800000000', realm: 'cn'}},
        quotaWindowsState: {intl: {byAccount: {}}},
        flashWindowsState: {},
        cnCreditSummary: null
    });
    api.renderCnFlashQuota({}, '2026-12');
    const out = elements.cnFlashQuota.innerHTML;
    assert.match(out, /等待首次使用/);
    assert.doesNotMatch(out, /本月预估已用/);
});

test('国际站 flash：模型级额度冷却时展示「今日额度已用完」与重置时间，不再显示等待首次使用', () => {
    const {api, elements} = buildHarness({
        credentialDisplayMap: {'a.json': {name: 'demo-intl-a@example.com', realm: 'intl'}},
        quotaWindowsState: {intl: {byAccount: {}}},
        flashWindowsState: {},
        modelCooldownsState: {
            'a.json': [{model: 'deepseek-v4.1-flash', remainingMs: 3600000, remainingStr: '1h', resetAt: '2026-12-19T18:00:00+08:00', source: 'quota'}]
        }
    });
    api.renderIntlFlashQuota({}, '2026-12');
    const out = elements.intlFlashQuota.innerHTML;
    assert.match(out, /今日额度已用完/);
    assert.match(out, /额度重置：\d{2}-\d{2} \d{2}:\d{2}/);
    // 仅账号级 flash 卡片不再显示等待首次使用；sg 汇总卡片不受影响
    assert.doesNotMatch(out, /deepseek-v4\.1-flash<\/strong><span>等待首次使用/);
});

test('国际站 flash：模型级冷却已解除（列表为空）时回退到本地估算', () => {
    const {api, elements} = buildHarness({
        credentialDisplayMap: {'a.json': {name: 'demo-intl-a@example.com', realm: 'intl'}},
        quotaWindowsState: {intl: {byAccount: {}}},
        flashWindowsState: {},
        modelCooldownsState: {}
    });
    api.renderIntlFlashQuota({}, '2026-12');
    const out = elements.intlFlashQuota.innerHTML;
    assert.match(out, /deepseek-v4\.1-flash<\/strong><span>等待首次使用/);
    assert.doesNotMatch(out, /今日额度已用完/);
});

test('国际站 flash：冷却的是其他模型时不影响 flash 卡片', () => {
    const {api, elements} = buildHarness({
        credentialDisplayMap: {'a.json': {name: 'demo-intl-a@example.com', realm: 'intl'}},
        quotaWindowsState: {intl: {byAccount: {}}},
        flashWindowsState: {},
        modelCooldownsState: {
            'a.json': [{model: 'gpt-5.5', remainingMs: 3600000, remainingStr: '1h', resetAt: '2026-12-19T18:00:00+08:00', source: 'quota'}]
        }
    });
    api.renderIntlFlashQuota({}, '2026-12');
    const out = elements.intlFlashQuota.innerHTML;
    assert.doesNotMatch(out, /今日额度已用完/);
    assert.match(out, /等待首次使用/);
});
