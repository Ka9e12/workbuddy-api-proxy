import test from 'node:test';
import assert from 'node:assert/strict';
import {
    EFFORT_ORDER,
    normalizeEffort,
    isExplicitDisable,
    extractReasoningMeta,
    resolveReasoningEffort
} from '../src/services/codebuddy/reasoning-effort.js';

/** 国内站 deepseek-v4.1-flash 的形态：可调档位 + 默认档 + 允许关闭思考 */
const META_CN_FLASH = {
    supportedEfforts: ['low', 'medium', 'high', 'max'],
    defaultEffort: 'max',
    fixedEffort: null,
    canDisableThinking: true
};

/** 国际站 deepseek-v4.1-flash 的形态：默认 high，且缺省 canDisableThinking */
const META_INTL_FLASH = {
    supportedEfforts: ['low', 'medium', 'high'],
    defaultEffort: 'high',
    fixedEffort: null,
    canDisableThinking: undefined
};

/** glm-5.3 的形态：只有 low/high，且关不掉思考 */
const META_CN_GLM = {
    supportedEfforts: ['low', 'high'],
    defaultEffort: 'high',
    fixedEffort: null,
    canDisableThinking: false
};

/** 固定档模型：只有一个 effort，没有 supportedEfforts */
const META_FIXED = {
    supportedEfforts: [],
    defaultEffort: null,
    fixedEffort: 'high',
    canDisableThinking: false
};

test('normalizeEffort：大小写与空白归一，未知档位返回 null', () => {
    assert.equal(normalizeEffort(' HIGH '), 'high');
    assert.equal(normalizeEffort('xhigh'), 'xhigh');
    assert.equal(normalizeEffort('max'), 'max');
    assert.equal(normalizeEffort('turbo'), null);
    assert.equal(normalizeEffort(undefined), null);
    assert.equal(normalizeEffort(null), null);
    assert.deepEqual(EFFORT_ORDER, ['low', 'medium', 'high', 'xhigh', 'max']);
});

test('isExplicitDisable：空串/none/off/disabled 视为关闭', () => {
    for (const v of ['', 'none', 'off', 'disabled', ' OFF ']) {
        assert.equal(isExplicitDisable(v), true, v);
    }
    for (const v of ['low', 'high', undefined, null]) {
        assert.equal(isExplicitDisable(v), false, String(v));
    }
});

test('extractReasoningMeta：解析 supportedEfforts 并去重排序', () => {
    const meta = extractReasoningMeta({
        id: 'm',
        reasoning: {
            supportedEfforts: ['high', 'low', 'medium', 'HIGH', 'weird'],
            defaultEffort: 'Medium',
            canDisableThinking: false
        }
    });
    assert.deepEqual(meta.supportedEfforts, ['low', 'medium', 'high']);
    assert.equal(meta.defaultEffort, 'medium');
    assert.equal(meta.fixedEffort, null);
    assert.equal(meta.canDisableThinking, false);
});

test('extractReasoningMeta：没有 reasoning 字段或全是无效值时返回 null', () => {
    assert.equal(extractReasoningMeta({id: 'm'}), null);
    assert.equal(extractReasoningMeta({id: 'm', reasoning: {}}), null);
    assert.equal(extractReasoningMeta({id: 'm', reasoning: {supportedEfforts: ['turbo']}}), null);
    assert.equal(extractReasoningMeta(null), null);
});

test('能力未知（meta=null）：关闭思考不发字段', () => {
    const d = resolveReasoningEffort(null, '', {disabled: true});
    assert.equal(d.effort, null);
    assert.equal(d.reason, 'disabled');
});

test('能力未知（meta=null）：low/medium/high 原样透传，xhigh/max 钳到 high', () => {
    assert.equal(resolveReasoningEffort(null, 'low').effort, 'low');
    assert.equal(resolveReasoningEffort(null, 'medium').effort, 'medium');
    assert.equal(resolveReasoningEffort(null, 'high').effort, 'high');
    assert.equal(resolveReasoningEffort(null, 'xhigh').effort, 'high');
    assert.equal(resolveReasoningEffort(null, 'xhigh').reason, 'unknown-capability-clamped');
    assert.equal(resolveReasoningEffort(null, 'max').effort, 'high');
});

test('能力未知（meta=null）：未指定时默认 high，haiku 不发字段', () => {
    assert.equal(resolveReasoningEffort(null, undefined).effort, 'high');
    assert.equal(resolveReasoningEffort(null, undefined, {model: 'claude-haiku-4.5'}).effort, null);
});

test('有元数据且未指定：用上游默认档（国内 max / 国际 high）', () => {
    const cn = resolveReasoningEffort(META_CN_FLASH, undefined);
    assert.equal(cn.effort, 'max');
    assert.equal(cn.reason, 'upstream-default');
    const intl = resolveReasoningEffort(META_INTL_FLASH, undefined);
    assert.equal(intl.effort, 'high');
    assert.equal(intl.reason, 'upstream-default');
});

test('有元数据且指定：命中原样发送', () => {
    for (const [meta, effort] of [
        [META_CN_FLASH, 'low'],
        [META_CN_FLASH, 'medium'],
        [META_CN_FLASH, 'high'],
        [META_CN_FLASH, 'max'],
        [META_INTL_FLASH, 'low'],
        [META_INTL_FLASH, 'medium'],
        [META_INTL_FLASH, 'high']
    ]) {
        const d = resolveReasoningEffort(meta, effort);
        assert.equal(d.effort, effort);
        assert.equal(d.reason, 'exact');
    }
});

test('有元数据且指定了不支持的档位：向上取最近，超过最高取最高', () => {
    // 国内 flash 不支持 xhigh：升到 max
    const xhigh = resolveReasoningEffort(META_CN_FLASH, 'xhigh');
    assert.equal(xhigh.effort, 'max');
    assert.equal(xhigh.reason, 'rounded-up');
    // 国际 flash 不支持 max：降到 high
    const max = resolveReasoningEffort(META_INTL_FLASH, 'max');
    assert.equal(max.effort, 'high');
    assert.equal(max.reason, 'clamped-to-max');
    // glm 只有 low/high：medium 升到 high
    const medium = resolveReasoningEffort(META_CN_GLM, 'medium');
    assert.equal(medium.effort, 'high');
    assert.equal(medium.reason, 'rounded-up');
});

test('固定档模型：无论请求什么档位都发固定档', () => {
    assert.equal(resolveReasoningEffort(META_FIXED, 'low').effort, 'high');
    assert.equal(resolveReasoningEffort(META_FIXED, 'low').reason, 'fixed-effort');
    assert.equal(resolveReasoningEffort(META_FIXED, undefined).effort, 'high');
    assert.equal(resolveReasoningEffort(META_FIXED, undefined).reason, 'fixed-effort');
});

test('关闭思考：canDisableThinking 为 true/undefined 时不发字段', () => {
    for (const meta of [META_CN_FLASH, META_INTL_FLASH]) {
        const d = resolveReasoningEffort(meta, '', {disabled: true});
        assert.equal(d.effort, null);
        assert.equal(d.reason, 'disabled');
    }
});

test('关闭思考：canDisableThinking=false 时落到最低档', () => {
    const glm = resolveReasoningEffort(META_CN_GLM, '', {disabled: true});
    assert.equal(glm.effort, 'low');
    assert.equal(glm.reason, 'cannot-disable');
    // 固定档且关不掉：仍然发固定档
    const fixed = resolveReasoningEffort(META_FIXED, '', {disabled: true});
    assert.equal(fixed.effort, 'high');
});

test('有 supportedEfforts 但没有默认档：优先 high，没有则向上取最近，再不行取最高', () => {
    const meta = {supportedEfforts: ['low', 'medium'], defaultEffort: null, fixedEffort: null, canDisableThinking: undefined};
    assert.equal(resolveReasoningEffort(meta, undefined).effort, 'medium');
    const high = {supportedEfforts: ['low', 'high', 'max'], defaultEffort: null, fixedEffort: null, canDisableThinking: undefined};
    assert.equal(resolveReasoningEffort(high, undefined).effort, 'high');
});
