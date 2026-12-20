import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

/**
 * 自动路由面板交互逻辑测试
 *
 * 直接从模板脚本抽出真实函数，在最小 DOM 替身上验证：
 * - 拖拽排序能把末尾项拖到任意位置并自动保存（key 不能含 NUL）
 * - 加号展开/收起添加区，添加成功后自动收起并保存
 * - 移除、开关切换自动保存，连续改动串行提交最新快照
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
    extractFunction('routingAccountLabel'),
    extractFunction('routingKeyOf'),
    extractFunction('renderRoutingChain'),
    extractFunction('bindRoutingChainDragSort'),
    extractFunction('addRoutingCandidate'),
    extractFunction('removeRoutingCandidate'),
    extractFunction('toggleRoutingAddForm'),
    extractFunction('saveRoutingConfig'),
    extractFunction('escapeHtml')
].join('\n\n');

class FakeClassList {
    constructor() { this.set = new Set(); }
    add(...names) { names.forEach((n) => this.set.add(n)); }
    remove(...names) { names.forEach((n) => this.set.delete(n)); }
    contains(name) { return this.set.has(name); }
}

function makeListEl() {
    const handlers = new Map();
    return {
        dataset: {},
        innerHTML: '',
        handlers,
        addEventListener(type, fn) { handlers.set(type, fn); },
        querySelectorAll() { return []; }
    };
}

function makeItem(key) {
    return {
        dataset: { key },
        classList: new FakeClassList(),
        getBoundingClientRect: () => ({top: 0, height: 40}),
        closest(sel) { return sel === '.routing-chain-item' ? this : null; }
    };
}

function makeHarness({chain = [], accounts = [], enabled = false} = {}) {
    const listEl = makeListEl();
    const elements = {
        aggregateEnabledInput: {checked: enabled},
        routingChainList: listEl,
        routingAddToggle: {
            attrs: {},
            setAttribute(k, v) { this.attrs[k] = String(v); },
            getAttribute(k) { return this.attrs[k]; }
        },
        routingAddForm: {style: {display: 'none'}},
        routingAddAccount: {value: '', innerHTML: ''},
        routingAddModel: {value: '', innerHTML: ''}
    };
    const doc = {getElementById(id) { return elements[id] || null; }};
    const fetchCalls = [];
    const toasts = [];
    const loadModelsCalls = {count: 0};
    let responder = null;
    const fakeFetch = (url, options) => {
        fetchCalls.push({url, options, body: JSON.parse(options.body)});
        if (responder) return responder(url, options);
        return Promise.resolve({ok: true, json: async () => ({message: '自动路由已保存', config: {}})});
    };
    fakeFetch.setResponder = (fn) => { responder = fn; };
    const showToast = (msg, type) => toasts.push({msg, type});
    const loadModels = () => { loadModelsCalls.count++; };
    const api = new Function(
        'document', 'fetch', 'API_BASE', 'showToast', 'loadModels', 'initialChain', 'initialAccounts',
        `
        let routingChain = initialChain;
        let routingAccounts = initialAccounts;
        let routingDragKey = null;
        let routingPendingRender = false;
        let routingSaveDirty = false;
        let routingSavePromise = null;
        let routingAppliedEnabled = false;
        ${FN_SOURCE}
        return {
            getChain: () => routingChain,
            setChain: (c) => { routingChain = c; },
            getDragKey: () => routingDragKey,
            isPendingRender: () => routingPendingRender,
            renderRoutingChain, bindRoutingChainDragSort, addRoutingCandidate,
            removeRoutingCandidate, toggleRoutingAddForm, saveRoutingConfig, routingKeyOf
        };
        `
    )(doc, fakeFetch, '/codebuddyFE', showToast, loadModels, chain.map((c) => ({...c})), accounts);
    return {api, elements, listEl, fetchCalls, toasts, loadModelsCalls, fakeFetch};
}

const flush = () => new Promise((r) => setTimeout(r, 0));

const ACCOUNTS = [
    {account: 'demo-intl-a@example.com.json', email: 'demo-intl-a@example.com', realm: 'intl', models: [{id: 'deepseek-v4.1-flash'}, {id: 'deepseek-v4.1-flash-sg'}]},
    {account: 'demo-intl-b@example.com.json', email: 'demo-intl-b@example.com', realm: 'intl', models: [{id: 'deepseek-v4.1-flash'}, {id: 'deepseek-v4.1-flash-sg'}]},
    {account: '13800000000.json', email: '13800000000', realm: 'cn', models: [{id: 'deepseek-v4.1-flash'}, {id: 'deepseek-v4.1-flash-sg'}]}
];

const FIVE = [
    {account: 'demo-intl-a@example.com.json', model: 'deepseek-v4.1-flash'},
    {account: 'demo-intl-b@example.com.json', model: 'deepseek-v4.1-flash'},
    {account: '13800000000.json', model: 'deepseek-v4.1-flash'},
    {account: 'demo-intl-a@example.com.json', model: 'deepseek-v4.1-flash-sg'},
    {account: 'demo-intl-b@example.com.json', model: 'deepseek-v4.1-flash-sg'}
];

test('routingKeyOf 不含 NUL，写进 HTML 属性后不会变成 U+FFFD', () => {
    const {api} = makeHarness({chain: FIVE, accounts: ACCOUNTS});
    for (const item of FIVE) {
        const key = api.routingKeyOf(item);
        assert.equal(key.includes('\u0000'), false, 'key 不能包含 NUL');
        assert.equal(key.includes('\uFFFD'), false, 'key 不能包含替换字符');
        assert.deepEqual(JSON.parse(key), [item.account, item.model]);
    }
    assert.equal(api.routingKeyOf(FIVE[0]) !== api.routingKeyOf(FIVE[3]), true, '同账号不同模型 key 必须不同');
});

test('渲染出的 data-key 经 HTML 转义后仍能还原成同一个 key', () => {
    const {api, listEl} = makeHarness({chain: FIVE, accounts: ACCOUNTS});
    api.renderRoutingChain();
    const rawKeys = [...listEl.innerHTML.matchAll(/data-key="([^"]*)"/g)].map((m) => m[1]);
    assert.equal(rawKeys.length, 5);
    const decode = (s) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
    for (let i = 0; i < FIVE.length; i++) {
        assert.equal(decode(rawKeys[i]), api.routingKeyOf(FIVE[i]));
    }
});

test('把末尾项拖到第一项上方，顺序改变并自动保存', async () => {
    const {api, listEl, fetchCalls} = makeHarness({chain: FIVE, accounts: ACCOUNTS, enabled: true});
    api.renderRoutingChain();
    assert.equal(listEl.handlers.has('dragstart'), true);
    const itemOf = (i) => makeItem(api.routingKeyOf(FIVE[i]));
    const last = itemOf(4);
    const first = itemOf(0);
    const dt = {setData() {}, effectAllowed: '', dropEffect: ''};
    // 真实浏览器里 dragstart 的 target 是手柄 span，closest 向上找到整行
    const handle = {closest: (sel) => (sel === '.routing-chain-item' ? last : null)};
    listEl.handlers.get('dragstart')({target: handle, dataTransfer: dt});
    assert.equal(api.getDragKey(), api.routingKeyOf(FIVE[4]));
    assert.equal(last.classList.contains('dragging'), true);
    listEl.handlers.get('dragover')({target: first, clientY: 5, preventDefault() {}, dataTransfer: dt});
    assert.equal(first.classList.contains('drop-above'), true);
    listEl.handlers.get('drop')({target: first, clientY: 5, preventDefault() {}});
    assert.deepEqual(api.getChain().map((c) => c.model), ['deepseek-v4.1-flash-sg', 'deepseek-v4.1-flash', 'deepseek-v4.1-flash', 'deepseek-v4.1-flash', 'deepseek-v4.1-flash-sg']);
    assert.equal(api.getChain()[0].account, 'demo-intl-b@example.com.json', '末尾项应排到第一位');
    await flush();
    assert.equal(fetchCalls.length, 1, '拖动完成后应自动保存一次');
    assert.equal(fetchCalls[0].url, '/codebuddyFE/routing');
    assert.equal(fetchCalls[0].options.method, 'POST');
    assert.deepEqual(fetchCalls[0].body.aggregateCandidates.map((c) => c.account), [
        'demo-intl-b@example.com.json', 'demo-intl-a@example.com.json', 'demo-intl-b@example.com.json', '13800000000.json', 'demo-intl-a@example.com.json'
    ]);
});

test('把第一项拖到末尾项下方，顺序改变并自动保存', async () => {
    const {api, listEl, fetchCalls} = makeHarness({chain: FIVE, accounts: ACCOUNTS});
    api.renderRoutingChain();
    const first = makeItem(api.routingKeyOf(FIVE[0]));
    const last = makeItem(api.routingKeyOf(FIVE[4]));
    const dt = {setData() {}, effectAllowed: '', dropEffect: ''};
    listEl.handlers.get('dragstart')({target: first, dataTransfer: dt});
    listEl.handlers.get('dragover')({target: last, clientY: 35, preventDefault() {}, dataTransfer: dt});
    assert.equal(last.classList.contains('drop-below'), true);
    listEl.handlers.get('drop')({target: last, clientY: 35, preventDefault() {}});
    assert.deepEqual(api.getChain().map((c) => c.model + '|' + c.account), [
        'deepseek-v4.1-flash|demo-intl-b@example.com.json',
        'deepseek-v4.1-flash|13800000000.json',
        'deepseek-v4.1-flash-sg|demo-intl-a@example.com.json',
        'deepseek-v4.1-flash-sg|demo-intl-b@example.com.json',
        'deepseek-v4.1-flash|demo-intl-a@example.com.json'
    ]);
    await flush();
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].body.aggregateCandidates[4].model, 'deepseek-v4.1-flash');
});

test('拖拽中重绘会延后到松手，不替换被拖节点', async () => {
    const {api, listEl} = makeHarness({chain: FIVE, accounts: ACCOUNTS});
    api.renderRoutingChain();
    const last = makeItem(api.routingKeyOf(FIVE[4]));
    const dt = {setData() {}, effectAllowed: '', dropEffect: ''};
    listEl.handlers.get('dragstart')({target: last, dataTransfer: dt});
    const before = listEl.innerHTML;
    api.renderRoutingChain();
    assert.equal(listEl.innerHTML, before, '拖拽中不应重绘');
    assert.equal(api.isPendingRender(), true);
    listEl.handlers.get('dragend')({});
    assert.equal(api.getDragKey(), null);
    assert.equal(api.isPendingRender(), false);
    assert.equal(listEl.handlers.has('drop'), true);
});

test('加号按钮展开/收起添加区，并同步 aria-expanded', () => {
    const {api, elements} = makeHarness({chain: FIVE, accounts: ACCOUNTS});
    api.toggleRoutingAddForm();
    assert.equal(elements.routingAddForm.style.display, 'flex');
    assert.equal(elements.routingAddToggle.getAttribute('aria-expanded'), 'true');
    api.toggleRoutingAddForm();
    assert.equal(elements.routingAddForm.style.display, 'none');
    assert.equal(elements.routingAddToggle.getAttribute('aria-expanded'), 'false');
    api.toggleRoutingAddForm(true);
    assert.equal(elements.routingAddForm.style.display, 'flex');
    api.toggleRoutingAddForm(false);
    assert.equal(elements.routingAddForm.style.display, 'none');
});

test('添加候选后自动保存并收起添加区，重复项不保存', async () => {
    const {api, elements, fetchCalls, toasts} = makeHarness({chain: FIVE, accounts: ACCOUNTS, enabled: true});
    api.renderRoutingChain();
    api.toggleRoutingAddForm();
    elements.routingAddAccount.value = '0';
    elements.routingAddModel.value = 'deepseek-v4.1-flash-sg';
    api.addRoutingCandidate();
    await flush();
    assert.equal(api.getChain().length, 5, '已存在的账号×模型不应重复添加');
    assert.equal(fetchCalls.length, 0);
    assert.equal(toasts[toasts.length - 1].type, 'error');
    elements.routingAddAccount.value = '2';
    elements.routingAddModel.value = 'deepseek-v4.1-flash-sg';
    api.addRoutingCandidate();
    await flush();
    assert.equal(api.getChain().length, 6);
    assert.equal(elements.routingAddForm.style.display, 'none', '添加成功后应自动收起');
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].body.aggregateCandidates.length, 6);
    assert.deepEqual(fetchCalls[0].body.aggregateCandidates[5], {account: '13800000000.json', model: 'deepseek-v4.1-flash-sg'});
});

test('移除候选后自动保存，开关切换也会自动保存', async () => {
    const {api, elements, fetchCalls, loadModelsCalls} = makeHarness({chain: FIVE, accounts: ACCOUNTS, enabled: true});
    api.renderRoutingChain();
    api.removeRoutingCandidate(4);
    await flush();
    assert.equal(api.getChain().length, 4);
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].body.aggregateCandidates.length, 4);
    elements.aggregateEnabledInput.checked = true;
    api.saveRoutingConfig();
    await flush();
    assert.equal(fetchCalls[1].body.aggregateEnabled, true);
    assert.equal(loadModelsCalls.count, 1, '开关状态变化才刷新模型列表');
    elements.aggregateEnabledInput.checked = false;
    api.saveRoutingConfig();
    await flush();
    assert.equal(fetchCalls[2].body.aggregateEnabled, false);
    assert.equal(loadModelsCalls.count, 2);
});

test('连续改动串行保存，后到的请求携带最新快照', async () => {
    const {api, elements, fetchCalls, fakeFetch} = makeHarness({chain: FIVE, accounts: ACCOUNTS, enabled: true});
    api.renderRoutingChain();
    const pending = [];
    fakeFetch.setResponder(() => new Promise((resolve) => {
        pending.push(() => resolve({ok: true, json: async () => ({message: '自动路由已保存', config: {}})}));
    }));
    api.removeRoutingCandidate(4);
    api.removeRoutingCandidate(3);
    assert.equal(fetchCalls.length, 1, '第一个请求在途时不应并发发第二个');
    pending.shift()();
    await flush();
    assert.equal(fetchCalls.length, 2, '第一个请求完成后补发最新状态');
    assert.equal(fetchCalls[1].body.aggregateCandidates.length, 3, '补发的请求应携带最新快照');
    pending.shift()();
    await flush();
    assert.equal(fetchCalls.length, 2, '没有新改动时不再发请求');
});

test('模板结构：添加区默认隐藏、只有加号入口、没有底部保存按钮', () => {
    const start = html.indexOf('<h2>自动路由</h2>');
    const end = html.indexOf('<h2>', start + 10);
    const card = html.slice(start, end);
    assert.equal(card.includes('id="routingAddToggle"'), true);
    assert.equal(card.includes('onclick="toggleRoutingAddForm()"'), true);
    assert.equal(/id="routingAddForm"[^>]*style="[^"]*display:none/.test(card), true, '添加区默认应隐藏');
    assert.equal(card.includes('onclick="saveRoutingConfig()"'), false, '不应再有手动保存按钮');
    assert.equal(card.includes('保存</button>'), false);
});
