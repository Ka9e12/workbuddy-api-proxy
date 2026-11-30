/**
 * 接入地址计算。
 *
 * 为什么单独抽一个模块：启动横幅、控制台帮助、三个管理面板都要展示接入地址，
 * 各算各的必然出现不一致。这里统一口径。
 *
 * @module utils/access-host
 */

import {networkInterfaces} from 'os';

/**
 * 虚拟网卡的接口名特征。
 *
 * Windows 的枚举顺序不固定，Wi-Fi Direct / 移动热点这类虚拟适配器经常排在真实网卡前面，
 * 而它带的 192.168.137.1 是 ICS 内网段，只有连着本机热点的设备能通。取到它当接入地址就是错的。
 */
const VIRTUAL_IFACE_PATTERN = /virtual|vmware|virtualbox|hyper-v|vethernet|tap|loopback|wi-fi direct|wifi direct|bluetooth|蓝牙|tailscale|zerotier|wsl|docker|vpn|tun|ppp/i;

// 真实网卡的优先顺序：无线/有线优先，其余兜底
const PREFERRED_IFACE_PATTERN = /^(wlan|wi-?fi|无线|以太网|ethernet|eth\d|en\d)/i;

function getHostBinding() {
    return process.env.HOST || '0.0.0.0';
}

function isLoopbackBinding() {
    const host = getHostBinding();
    return host === 'localhost' || host === '::1' || host.startsWith('127.');
}

/**
 * 获取本机内网 IP 地址。
 *
 * 过滤虚拟网卡和链路本地地址后，按真实网卡优先排序取第一个。
 * 这样开机后无论网卡枚举顺序怎么变，拿到的都是同一块网卡的地址。
 */
export function getLocalIp() {
    const candidates = [];
    for (const [name, interfaces] of Object.entries(networkInterfaces())) {
        for (const iface of interfaces || []) {
            if (iface.internal || iface.family !== 'IPv4') continue;
            // 169.254.x.x 是 DHCP 失败时的链路本地地址，连不通
            if (iface.address.startsWith('169.254.')) continue;
            // 192.168.137.x 是 Windows 移动热点/ICS 的固定段，属于虚拟网卡
            if (iface.address.startsWith('192.168.137.')) continue;
            if (VIRTUAL_IFACE_PATTERN.test(name)) continue;
            candidates.push({name, address: iface.address});
        }
    }
    if (!candidates.length) return null;
    const preferred = candidates.find(c => PREFERRED_IFACE_PATTERN.test(c.name));
    return (preferred || candidates[0]).address;
}

/**
 * 本机推荐主机名。
 *
 * 默认 127.0.0.1 —— loopback 不受 DHCP 租约、Wi-Fi 切换、网卡枚举顺序影响，填一次永远有效。
 * 需要固定对外地址时（如 Tailscale 的 100.x.x.x），用 PUBLIC_HOST 显式指定。
 */
export function getDisplayHost() {
    if (isLoopbackBinding()) return getHostBinding();
    return process.env.PUBLIC_HOST || '127.0.0.1';
}

/**
 * 局域网访问主机名。绑定 loopback 时没有意义，返回 null。
 */
export function getLanHost() {
    if (isLoopbackBinding()) return null;
    if (process.env.PUBLIC_HOST) return process.env.PUBLIC_HOST;
    return getLocalIp();
}

/**
 * 本机推荐基址，如 http://127.0.0.1:3088
 */
export function getRecommendedBaseUrl() {
    const port = process.env.PORT || 3088;
    return `http://${getDisplayHost()}:${port}`;
}

/**
 * 局域网基址，如 http://10.252.114.174:3088；无内网地址时返回 null
 */
export function getLanBaseUrl() {
    const lanHost = getLanHost();
    if (!lanHost || lanHost === getDisplayHost()) return null;
    const port = process.env.PORT || 3088;
    return `http://${lanHost}:${port}`;
}
