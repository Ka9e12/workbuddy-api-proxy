import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));

function read(...parts) {
    return readFileSync(join(root, ...parts), 'utf8');
}

test('路由候选池按凭证对象判站点，国际站账号不会被标成国内站', () => {
    const route = read('src/routes/codebuddy-frontend.js');
    // realmKeyOf 读的是 credential 对象上的 base_url / domain；
    // 传字符串时属性取不到，会恒判成 cn，面板把国际站账号显示成「国内站」。
    assert.match(route, /const realm = realmKeyOf\(data\);/);
    assert.doesNotMatch(route, /realmKeyOf\(data\.base_url\)/);
});
