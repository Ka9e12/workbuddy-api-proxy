import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));

function read(...parts) {
    return readFileSync(join(root, ...parts), 'utf8');
}

test('批量签到接口以 NDJSON 逐行回填并支持客户端断开中止', () => {
    const route = read('src/routes/codebuddy-frontend.js');
    // 路由存在且是 NDJSON
    assert.match(route, /pathname === '\/codebuddyFE\/billing\/checkin-batch' && method === 'POST'/);
    assert.match(route, /application\/x-ndjson/);
    assert.match(route, /res\.on\('close', \(\) => \{ closed = true; \}\)/);
    assert.match(route, /shouldStop: \(\) => closed/);
    assert.match(route, /writeLine\(\{type: 'item', index, total, \.\.\.item\}\)/);
    assert.match(route, /writeLine\(\{type: 'done', total: results\.length\}\)/);
    // 每个账号完成后统一写盘一次（进度回调后仍落盘）
    const billing = read('src/services/codebuddy/billing.js');
    assert.match(billing, /export async function checkinAllDomestic\(\{force = false, onItem, shouldStop\} = \{\}\)/);
    assert.match(billing, /if \(typeof shouldStop === 'function' && shouldStop\(\)\) break;/);
    assert.match(billing, /if \(typeof onItem !== 'function'\) return;/);
    assert.match(billing, /emit\(item, i\)/);
});

test('面板积分刷新三态 + 防乱序 + 失败保留旧值', () => {
    const html = read('src/templates/codebuddy-admin.html');
    assert.match(html, /let billingGeneration = 0;/);
    assert.match(html, /let billingHasData = false;/);
    assert.match(html, /const gen = \+\+billingGeneration;/);
    // 旧请求回包被世代号丢弃
    assert.match(html, /if \(gen !== billingGeneration\) return;/);
    // 首次没数据仍显示查询中
    assert.match(html, /if \(!billingHasData\) \{\s*list\.innerHTML = '<div class="empty-state"><p>查询中\.\.\. <span class="loading"><\/span><\/p><\/div>';/);
    // 有数据时失败不清空，只提示
    assert.match(html, /showToast\('积分刷新失败，显示的是上次数据: ' \+ error\.message, 'error'\);/);
});

test('批量签到走 NDJSON 流，再次点击可取消', () => {
    const html = read('src/templates/codebuddy-admin.html');
    assert.match(html, /let billingBatchController = null;/);
    assert.match(html, /fetch\('\/codebuddyFE\/billing\/checkin-batch', \{/);
    assert.match(html, /signal: controller\.signal/);
    assert.match(html, /billingBatchController\.abort\(\);/);
    assert.match(html, /reader\.read\(\)/);
    assert.match(html, /for \(;;\) \{/);
});

test('探测出额度用完时记成模型锁，面板测完刷新账号徽标', () => {
    const route = read('src/routes/codebuddy-frontend.js');
    assert.match(route, /result\.status === 'quota'/);
    assert.match(route, /manager\.markModelCooldown\(index, result\.model, manager\.constructor\.MODEL_COOLDOWN, \{/);
    assert.match(route, /source: 'quota'/);
    assert.match(route, /manager\.clearModelCooldown\(index, result\.model\)/);
    const html = read('src/templates/codebuddy-admin.html');
    // 测完后刷新一次账号列表，模型锁徽标才会立刻出现在账号右侧
    assert.match(html, /summaryEl\.innerHTML = text;\s*\/\/ 探测可能新记\/解除了模型锁[\s\S]*?loadCredentials\(\);/);
});
