import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

/**
 * 积分保护面板开关交互测试
 *
 * 直接从模板脚本抽出真实函数，在最小 DOM 替身上验证：
 * - 切换时立即同步开关状态并 POST /codebuddyFE/billing/credits-protection
 * - 成功按服务端返回值定格状态；失败/网络异常回滚并提示
 * - 连点时只认最后一次请求的回包，旧回包不覆盖新状态
 * - 模板里开关默认开启，且 refreshBilling 会同步去掉旧接口缺省字段问题
 */

const html = readFileSync(new URL('../src/templates/codebuddy-admin.html', import.meta.url), 'utf8');
// 取最后一个内联脚本：<head> 里还有首屏主题脚本
const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].at(-1)[1];

function extractFunction(name) {
    const marker = `function ${name}`;
    let start = script.indexOf(marker);
    if (start < 0) throw new Error(`模板里找不到 ${marker}`);
    // 保留 async 前缀，否则抽出来的函数体里 await 不是合法语法
    if (script.slice(Math.max(0, start - 6), start) === 'async ') start -= 6;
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
    extractFunction('syncCreditsProtectionUi'),
    extractFunction('toggleCreditsProtection')
].join('\n\n');

function makeHarness({protectionEnabled = true, responder = null} = {}) {
    class FakeClassList {
        constructor() { this.set = new Set(protectionEnabled ? ['is-on'] : []); }
        toggle(name, on) { if (on) this.set.add(name); else this.set.delete(name); }
        contains(name) { return this.set.has(name); }
    }
    const elements = {
        intlCreditsProtectionToggle: {
            checked: protectionEnabled,
            attrs: {},
            setAttribute(k, v) { this.attrs[k] = String(v); }
        },
        creditsProtectionState: {textContent: protectionEnabled ? '已开启' : '已关闭'}
    };
    const doc = {getElementById(id) { return elements[id] || null; }};
    const fetchCalls = [];
    const toasts = [];
    const fakeFetch = (url, options) => {
        fetchCalls.push({url, options, body: options && options.body ? JSON.parse(options.body) : null});
        if (responder) return responder(url, options, fetchCalls.length);
        const sent = fetchCalls[fetchCalls.length - 1].body;
        return Promise.resolve({ok: true, json: async () => ({message: sent.enabled ? '已启用积分保护' : '已关闭积分保护', creditsProtection: sent.enabled})});
    };
    const showToast = (msg, type) => toasts.push({msg, type});
    const api = new Function(
        'document', 'fetch', 'showToast',
        `let creditsProtectionRequestSeq = 0;
        ${FN_SOURCE}
        return {syncCreditsProtectionUi, toggleCreditsProtection};
        `
    )(doc, fakeFetch, showToast);
    const isOn = () => {
        const input = elements.intlCreditsProtectionToggle;
        const on = input.checked === true;
        const state = elements.creditsProtectionState.textContent;
        assert.equal(state, on ? '已开启' : '已关闭', '文案应与状态一致');
        assert.equal(input.attrs['aria-checked'], String(on), 'aria-checked 应同步');
        assert.equal(input.attrs['role'], undefined, 'role 在 HTML 属性里，不在 JS 设置');
    };
    return {elements, fetchCalls, toasts, isOn, ...api};
}

test('模板：积分保护开关默认开启，位于顶部状态栏，说明只放在悬浮提示里', () => {
    const topbarStart = html.indexOf('<header class="topbar">');
    const topbarEnd = html.indexOf('</header>', topbarStart);
    const rowStart = html.indexOf('id="creditsProtectionRow"');
    assert.ok(topbarStart >= 0 && rowStart > topbarStart && rowStart < topbarEnd, '开关应在顶部状态栏内');
    // 顶部栏里不应该再嵌着那段说明文字，说明只在 title 悬浮提示里
    const rowTag = html.slice(rowStart, html.indexOf('>', rowStart));
    assert.match(rowTag, /title="[^"]*暂停使用它的计费模型[^"]*关闭后不再拦截。"/);
    assert.equal(html.includes('<p>国际站账号可用积分'), false, '说明文字不应作为页面正文显示');
    assert.match(html, /id="intlCreditsProtectionToggle"[^>]*role="switch"[^>]*checked/);
    assert.match(html, /onchange="toggleCreditsProtection\(this\)"/);
    assert.match(script, /syncCreditsProtectionUi\(data\.creditsProtection !== false\)/, 'refreshBilling 应同步开关状态');
    // 积分与签到卡片里不再放这个开关
    const cardStart = html.indexOf('<h2>积分与签到</h2>');
    const cardEnd = html.indexOf('id="billingList"');
    assert.ok(cardStart >= 0 && cardEnd > cardStart);
    assert.equal(html.slice(cardStart, cardEnd).includes('intlCreditsProtectionToggle'), false, '积分与签到卡片不应再出现积分保护开关');
});

test('关闭积分保护：立即更新界面并 POST enabled=false，成功后提示', async () => {
    const h = makeHarness({protectionEnabled: true});
    h.elements.intlCreditsProtectionToggle.checked = false;
    await h.toggleCreditsProtection(h.elements.intlCreditsProtectionToggle);
    assert.equal(h.fetchCalls.length, 1);
    assert.equal(h.fetchCalls[0].url, '/codebuddyFE/billing/credits-protection');
    assert.equal(h.fetchCalls[0].options.method, 'POST');
    assert.deepEqual(h.fetchCalls[0].body, {enabled: false});
    h.isOn();
    assert.equal(h.elements.intlCreditsProtectionToggle.checked, false);
    assert.equal(h.toasts.at(-1).msg, '已关闭积分保护');
    assert.equal(h.toasts.at(-1).type, undefined);
});

test('开启积分保护：POST enabled=true 并更新为已开启', async () => {
    const h = makeHarness({protectionEnabled: false});
    h.elements.intlCreditsProtectionToggle.checked = true;
    await h.toggleCreditsProtection(h.elements.intlCreditsProtectionToggle);
    assert.deepEqual(h.fetchCalls[0].body, {enabled: true});
    h.isOn();
    assert.equal(h.elements.intlCreditsProtectionToggle.checked, true);
    assert.equal(h.toasts.at(-1).msg, '已启用积分保护');
});

test('服务端返回失败：回滚开关并错误提示', async () => {
    const h = makeHarness({
        protectionEnabled: true,
        responder: () => Promise.resolve({ok: false, json: async () => ({error: '保存失败'})})
    });
    h.elements.intlCreditsProtectionToggle.checked = false;
    await h.toggleCreditsProtection(h.elements.intlCreditsProtectionToggle);
    h.isOn();
    assert.equal(h.elements.intlCreditsProtectionToggle.checked, true, '失败后应回到开启');
    assert.equal(h.toasts.at(-1).msg, '保存失败');
    assert.equal(h.toasts.at(-1).type, 'error');
});

test('网络异常：回滚开关并错误提示', async () => {
    const h = makeHarness({
        protectionEnabled: false,
        responder: () => Promise.reject(new Error('offline'))
    });
    h.elements.intlCreditsProtectionToggle.checked = true;
    await h.toggleCreditsProtection(h.elements.intlCreditsProtectionToggle);
    h.isOn();
    assert.equal(h.elements.intlCreditsProtectionToggle.checked, false, '异常后应回到关闭');
    assert.equal(h.toasts.at(-1).msg, '配置失败: offline');
    assert.equal(h.toasts.at(-1).type, 'error');
});

test('连点防乱序：慢的旧回包不覆盖新状态', async () => {
    const pending = [];
    const h = makeHarness({
        protectionEnabled: true,
        responder: (url, options) => new Promise((resolve) => {
            const sent = JSON.parse(options.body);
            pending.push({sent, resolve});
        })
    });
    const input = h.elements.intlCreditsProtectionToggle;
    input.checked = false;
    const p1 = h.toggleCreditsProtection(input);
    input.checked = true;
    const p2 = h.toggleCreditsProtection(input);
    assert.equal(pending.length, 2);
    // 第二次（开启）先回包
    pending[1].resolve({ok: true, json: async () => ({message: '已启用积分保护', creditsProtection: true})});
    await p2;
    // 第一次（关闭）迟到的成功回包应被丢弃，不覆盖已开启的状态
    pending[0].resolve({ok: true, json: async () => ({message: '已关闭积分保护', creditsProtection: false})});
    await p1;
    h.isOn();
    assert.equal(input.checked, true, '最终应以最后一次操作为准');
    assert.equal(h.toasts.length, 1, '迟到的旧回包不应再弹提示');
});

test('连点防乱序：旧请求失败也不回滚新状态', async () => {
    const pending = [];
    const h = makeHarness({
        protectionEnabled: true,
        responder: (url, options) => new Promise((resolve) => {
            pending.push({resolve});
        })
    });
    const input = h.elements.intlCreditsProtectionToggle;
    input.checked = false;
    const p1 = h.toggleCreditsProtection(input);
    input.checked = true;
    const p2 = h.toggleCreditsProtection(input);
    pending[1].resolve({ok: true, json: async () => ({message: '已启用积分保护', creditsProtection: true})});
    await p2;
    pending[0].resolve({ok: false, json: async () => ({error: '保存失败'})});
    await p1;
    h.isOn();
    assert.equal(input.checked, true, '旧请求失败不应把新状态回滚成关闭');
    assert.equal(h.toasts.length, 1);
});
