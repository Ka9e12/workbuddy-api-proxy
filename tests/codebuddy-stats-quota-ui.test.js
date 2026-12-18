import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

/**
 * 使用统计月预估卡片文案测试
 * 国际站 flash-sg 与国内站 flash 两张汇总卡：展示「本月预估已用 X 万 tokens · 剩余可用 Y 万 tokens」，
 * 不再展示「本月预估上限约 ...」。数字必须与进度条同口径（已用 + 剩余 ≈ 上限）。
 */

const html = readFileSync(new URL('../src/templates/codebuddy-admin.html', import.meta.url), 'utf8');
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];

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

function buildHarness({credentialDisplayMap = {}, quotaWindowsState = null, flashWindowsState = null, intlCreditSummary = null, cnCreditSummary = null} = {}) {
    const elements = {
        intlFlashQuota: {innerHTML: ''},
        cnFlashQuota: {innerHTML: ''}
    };
    const doc = {getElementById(id) { return elements[id] || null; }};
    const api = new Function(
        'document', 'credentialDisplayMap', 'quotaWindowsState', 'flashWindowsState', 'intlCreditSummary', 'cnCreditSummary',
        `
        ${CONST_SOURCE}
        ${FN_SOURCE}
        return {formatWanTokens, renderIntlFlashQuota, renderCnFlashQuota};
        `
    )(doc, credentialDisplayMap, quotaWindowsState, flashWindowsState, intlCreditSummary, cnCreditSummary);
    return {api, elements};
}

function monthlySeries(input, output, credit) {
    return {input: [input], output: [output], credit: [credit], calls: [1], cache: [0]};
}

test('formatWanTokens：统一以万为单位，大数取整、小数保留两位', () => {
    const {api} = buildHarness();
    assert.equal(api.formatWanTokens(109000000), '10900万');
    assert.equal(api.formatWanTokens(163000000), '16300万');
    assert.equal(api.formatWanTokens(1156400), '116万');
    assert.equal(api.formatWanTokens(0), '0.00万');
    assert.equal(api.formatWanTokens(-12345), '0.00万');
});

test('国际站 flash-sg：展示本月预估已用 / 剩余可用万 tokens，不再显示预估上限', () => {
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
    assert.match(out, /本月预估已用 10816万 tokens/);
    assert.match(out, /剩余可用 [0-9.]+万 tokens/);
    assert.doesNotMatch(out, /本月预估上限/);
    // 上限 = (183.19 + 368.17) / (368.17 / 108156400) ≈ 1.6193 亿 tokens
    const limit = (183.19 + 368.17) / (368.17 / 108156400);
    const remainWan = ((limit - 108156400) / 10000).toFixed(0);
    assert.match(out, new RegExp('剩余可用 ' + remainWan + '万 tokens'));
    // 已用 + 剩余 ≈ 上限（四舍五入到万）
    const usedMatch = out.match(/本月预估已用 ([0-9.]+)万/);
    const remainMatch = out.match(/剩余可用 ([0-9.]+)万/);
    assert.ok(Math.abs(Number(usedMatch[1]) + Number(remainMatch[1]) - limit / 10000) < 1);
});

test('国内站 flash：展示本月预估已用 / 剩余可用万 tokens，不再显示预估上限', () => {
    const flash = monthlySeries(162000000, 1891400, 2311.82);
    const {api, elements} = buildHarness({
        credentialDisplayMap: {'c.json': {name: '13800000000', realm: 'cn'}},
        quotaWindowsState: {intl: {byAccount: {}}},
        flashWindowsState: {},
        cnCreditSummary: {available: 100, accountCount: 1}
    });
    api.renderCnFlashQuota({[ 'deepseek-v4.1-flash' ]: flash}, '2026-12');
    const out = elements.cnFlashQuota.innerHTML;
    assert.match(out, /本月预估已用 16389万 tokens/);
    assert.match(out, /剩余可用 [0-9.]+万 tokens/);
    assert.doesNotMatch(out, /本月预估上限/);
    const limit = (100 + 2311.82) / (2311.82 / 163891400);
    const remainWan = ((limit - 163891400) / 10000).toFixed(0);
    assert.match(out, new RegExp('剩余可用 ' + remainWan + '万 tokens'));
    const usedMatch = out.match(/本月预估已用 ([0-9.]+)万/);
    const remainMatch = out.match(/剩余可用 ([0-9.]+)万/);
    assert.ok(Math.abs(Number(usedMatch[1]) + Number(remainMatch[1]) - limit / 10000) < 1);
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
    // 可用 10、本月消耗 100：剩余 = 已用 * 10 / 100 = 2000万
    assert.match(out, /剩余可用 2000万 tokens/);
    assert.doesNotMatch(out, /剩余可用 -/);
    assert.equal(api.formatWanTokens(-12345), '0.00万');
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
