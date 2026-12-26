/**
 * HTTP 客户端封装模块
 * 使用 Node.js 原生 http/https 模块
 * 作为代理中间层，不做重试，直接透传结果
 * @module utils/http-client
 */

import https from 'https';
import http from 'http';
import {URL} from 'url';
import {createGunzip, createInflate, createBrotliDecompress} from 'zlib';
import {HttpsProxyAgent} from 'https-proxy-agent';
import {SocksProxyAgent} from 'socks-proxy-agent';
import logger from './logger.js';

// ==================== 网络错误分类 ====================

const TRANSIENT_NETWORK_CODES = new Set([
    'ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'EPIPE',
    'ERR_TLS_CERT_ALTNAME_INVALID', 'ERR_SSL_DECRYPTION_FAILED_OR_BAD_RECORD_MAC',
    'ECONNABORTED', 'ENOTFOUND', 'EAI_AGAIN', 'ERR_SSL_PROTOCOL_ERROR'
]);

export class UpstreamNetworkError extends Error {
    constructor(message, code) {
        super(message);
        this.name = 'UpstreamNetworkError';
        this.code = code || 'NETWORK_ERROR';
    }
}

/**
 * 上游流空闲超时（两次数据块之间超过阈值）。
 * 关键：继承 UpstreamNetworkError，因此 isNetworkError() 返回 true——
 * 这是"网络/链路问题不罚账号"的接缝：上游卡死（可能是链路或上游侧问题）
 * 不该被判为账号故障而熔断。
 */
export class UpstreamIdleTimeout extends UpstreamNetworkError {
    constructor(message, idleMs) {
        super(message, 'ETIMEDOUT');
        this.name = 'UpstreamIdleTimeout';
        this.idleMs = idleMs;
    }
}

export function isNetworkError(err) {
    if (err instanceof UpstreamNetworkError) return true;
    return TRANSIENT_NETWORK_CODES.has(err.code) || TRANSIENT_NETWORK_CODES.has(err.errno);
}

// 流阶段的空闲治理直接复用 Node 内建的 req.setTimeout()（socket 空闲超时，天然按每次
// 数据活动重置）。**不要**另造一个监听流的看门狗：那样容易与消费方的 data/readable
// 模式错配，导致计时器永不清零、正常请求被误杀（本项目曾因此让所有非流式请求误报 30s 超时）。

// ==================== 连接池配置 ====================
const POOL_CONFIG = {
    maxSockets: 100,
    maxFreeSockets: 10,
    // 空闲 socket 最长存活时间（毫秒）。
    //
    // **这是 ECONNRESET 的主要来源**：不主动回收空闲连接时，Node 会让它们
    // 一直留在池里，而上游/中间的 NAT、负载均衡通常在 30-90 秒静默关闭空闲
    // 连接。代理复用到这种已死的连接时收到 ECONNRESET —— 发生时机取决于
    // 对端策略，所以表现为「偶发、无法稳定复现」。
    //
    // 注意：Node 原生 Agent **没有** freeSocketTimeout 选项（那是
    // https-proxy-agent 的参数，混用会静默失效）。正确做法是监听 'free'
    // 事件，给空闲 socket 挂 setTimeout 主动销毁。
    freeSocketTimeout: 20000,
    // 正在使用的 socket 超时（首字节前的兜底，实际由 req.setTimeout 精细控制）
    timeout: 60000,
    scheduling: 'fifo'
};

/**
 * 给 Agent 挂上空闲连接回收。
 *
 * 'free' 事件在 socket 归还池子时触发，此时它不再被任何请求使用。
 * 这里只调用不带回调的 setTimeout 来设置空闲阈值，不注册任何 'timeout'
 * 监听器：Node 原生 Agent 在创建连接时已挂了唯一的 onTimeout 处理器
 * （socket 在 freeSockets 中时销毁），而复用连接时 Agent 会重设该阈值。
 * 若每次 free 都传一个新的回调，setTimeout 内的 once('timeout', cb) 会
 * 不断累积监听器（>10 触发 MaxListenersExceededWarning），且连接被复用后
 * 传输阶段超时会触发所有累积的旧回调，把它们误杀。
 *
 * @param {import('http').Agent} agent
 */
function attachIdleReaper(agent) {
    agent.on('free', (socket) => {
        if (socket.destroyed) return;
        socket.setTimeout(POOL_CONFIG.freeSocketTimeout);
    });
    return agent;
}

const globalAgents = {
    http: attachIdleReaper(new http.Agent({
        keepAlive: true,
        // 每 15 秒发一次 TCP keep-alive 探测：能在 socket 已被对端关闭时
        // 尽早发现，而不是等到下次复用时才暴露成 ECONNRESET。
        keepAliveMsecs: 15000,
        maxSockets: POOL_CONFIG.maxSockets,
        maxFreeSockets: POOL_CONFIG.maxFreeSockets,
        timeout: POOL_CONFIG.timeout,
        scheduling: POOL_CONFIG.scheduling
    })),
    https: attachIdleReaper(new https.Agent({
        keepAlive: true,
        keepAliveMsecs: 15000,
        maxSockets: POOL_CONFIG.maxSockets,
        maxFreeSockets: POOL_CONFIG.maxFreeSockets,
        timeout: POOL_CONFIG.timeout,
        scheduling: POOL_CONFIG.scheduling
    }))
};

const proxyAgentCache = new Map();

function describeProxyUrl(proxyUrl) {
    try {
        const parsed = new URL(proxyUrl);
        if (parsed.username || parsed.password) {
            parsed.username = '***';
            parsed.password = '***';
        }
        return parsed.toString();
    } catch {
        return proxyUrl;
    }
}

function getProxyAgent(proxyUrl, isHttps, rejectUnauthorized) {
    const cacheKey = `${proxyUrl}:${isHttps ? 'https' : 'http'}:${rejectUnauthorized === false ? 'tls-skip' : 'tls-verify'}`;

    if (proxyAgentCache.has(cacheKey)) {
        return proxyAgentCache.get(cacheKey);
    }

    let agent;
    try {
        const proxyOpts = {rejectUnauthorized};
        if (proxyUrl.startsWith('socks')) {
            agent = new SocksProxyAgent(proxyUrl, proxyOpts);
        } else {
            agent = new HttpsProxyAgent(proxyUrl, proxyOpts);
        }

        // 代理链路同样要限制空闲连接存活：出口节点（尤其机场/代理池）
        // 往往比直连更早静默关闭空闲连接，复用会直接给 ECONNRESET。
        agent.maxSockets = POOL_CONFIG.maxSockets;
        agent.maxFreeSockets = POOL_CONFIG.maxFreeSockets;
        attachIdleReaper(agent);

        proxyAgentCache.set(cacheKey, agent);
        return agent;
    } catch (err) {
        logger.warn(`代理配置失败: ${err.message}`);
        return null;
    }
}

/**
 * 发送 HTTP 请求，不重试，直接透传结果
 * @param {string} url - 请求 URL
 * @param {object} options - 请求选项
 * @param {string} options.method - HTTP 方法
 * @param {object} options.headers - 请求头
 * @param {string} [options.body] - 请求体
 * @param {number} [options.timeout] - 请求超时时间（毫秒），默认 120000
 * @param {boolean} [options.rejectUnauthorized] - 是否校验 TLS 证书
 * @returns {Promise<{status: number, headers: object, body: import('stream').Readable}>}
 */
export function request(url, options = {}) {
    return new Promise((resolve, reject) => {
        let parsedUrl;
        try {
            parsedUrl = new URL(url);
        } catch (e) {
            logger.error(`无效的 URL: "${url}"`);
            reject(new Error(`Invalid URL: ${url}`));
            return;
        }

        const isHttps = parsedUrl.protocol === 'https:';
        const protocol = isHttps ? https : http;

        const headers = {...options.headers};

        const rejectUnauthorized = typeof options.rejectUnauthorized === 'boolean'
            ? options.rejectUnauthorized
            : process.env.NODE_TLS_REJECT_UNAUTHORIZED !== '0';

        let agent;
        if (options.agent) {
            agent = options.agent;
        } else {
            // proxyUrl === null 表示该账号显式强制直连（账号级代理配置里的 "direct"），
            // 不能回退到全局 HTTPS_PROXY；undefined 才回退到全局代理/直连。
            const proxyUrl = options.proxyUrl !== undefined
                ? options.proxyUrl
                : (process.env.HTTPS_PROXY || process.env.HTTP_PROXY || process.env.https_proxy || process.env.http_proxy);
            if (proxyUrl) {
                agent = getProxyAgent(proxyUrl, isHttps, rejectUnauthorized);
                if (!agent) {
                    reject(new Error(`Invalid proxy config: ${describeProxyUrl(proxyUrl)}`));
                    return;
                }
            } else {
                agent = isHttps ? globalAgents.https : globalAgents.http;
            }
        }

        let hasAcceptEncoding = false;
        for (const key in headers) {
            if (key.toLowerCase() === 'accept-encoding') {
                hasAcceptEncoding = true;
                break;
            }
        }
        if (!hasAcceptEncoding) {
            headers['Accept-Encoding'] = 'gzip, deflate, br';
        }

        const requestTimeout = options.timeout || 120000;

        const requestOptions = {
            hostname: parsedUrl.hostname,
            port: parsedUrl.port || (isHttps ? 443 : 80),
            path: parsedUrl.pathname + parsedUrl.search,
            method: options.method || 'GET',
            headers,
            agent: agent || undefined,
            rejectUnauthorized
        };

        let hardTimeout = null;
        const clearHardTimeout = () => {
            if (hardTimeout) {
                clearTimeout(hardTimeout);
                hardTimeout = null;
            }
        };

        // 流阶段标记与当前消费流（供唯一的 socket 空闲超时监听器判断阶段/销毁目标）
        let inStreamPhase = false;
        let activeBody = null;

        const req = protocol.request(requestOptions, (res) => {
            clearHardTimeout();
            // 首字节已到达。注意：**不要**在这里 req.setTimeout(0)——那会关掉 Node 内建的
            // socket 空闲超时，而它正是"按每次数据活动自动重置"的正确机制（慢速长流不会被误杀，
            // 真正卡死才会触发）。流阶段的空闲治理就交给它。
            let responseBody = res;
            const contentEncodingKey = Object.keys(res.headers).find((key) => key.toLowerCase() === 'content-encoding');
            const encoding = contentEncodingKey ? res.headers[contentEncodingKey] : null;

            if (encoding) {
                const encodingLower = encoding.toLowerCase();

                try {
                    let decompressStream = null;
                    if (encodingLower.includes('br')) {
                        decompressStream = createBrotliDecompress();
                    } else if (encodingLower.includes('gzip')) {
                        decompressStream = createGunzip();
                    } else if (encodingLower.includes('deflate')) {
                        decompressStream = createInflate();
                    }

                    if (decompressStream) {
                        decompressStream.on('error', (decompressErr) => {
                            logger.warn(`解压流错误: ${decompressErr.message}，回退到原始响应`);
                            decompressStream.destroy();
                        });
                        responseBody = res.pipe(decompressStream);
                        delete res.headers[contentEncodingKey];
                    }
                } catch (decompressErr) {
                    logger.warn(`解压初始化失败: ${decompressErr.message}`);
                }
            }

            // 进入流阶段：把 socket 空闲阈值切到 idleTimeout（未指定则沿用 requestTimeout）。
            // 注意：只改阈值，不新增监听器（见下方唯一的 req.setTimeout 注册点）。
            const idleMs = Number(options.idleTimeout) || 0;
            inStreamPhase = true;
            activeBody = responseBody;
            if (idleMs > 0) {
                req.setTimeout(idleMs);
            }

            resolve({
                status: res.statusCode,
                headers: res.headers,
                body: responseBody,
                // 暴露 ClientRequest：上游在响应头之后、首块数据之前重置连接时，
                // Node 只在 req 上发 error，响应流一个事件都不发。
                // 调用方要判断「首内容前断流」就必须能监听它。
                request: req
            });
        });

        let isDone = false;
        const done = (err) => {
            if (!isDone) {
                isDone = true;
                clearHardTimeout();
                const wrapped = err instanceof UpstreamNetworkError
                    ? err
                    : new UpstreamNetworkError(err.message, err.code || err.errno);
                reject(wrapped);
            }
        };

        hardTimeout = setTimeout(() => {
            logger.error(`请求硬超时 (${requestTimeout}ms): ${url}`);
            req.destroy();
            done(new UpstreamNetworkError(`Request timeout after ${requestTimeout}ms`, 'ETIMEDOUT'));
        }, requestTimeout);

        // 唯一的 socket 空闲超时监听器（Node 内建，天然按每次数据活动重置）：
        // - 首字节阶段：报普通请求超时
        // - 流阶段：报 UpstreamIdleTimeout（被判定为网络问题，不罚账号）
        req.setTimeout(requestTimeout, () => {
            if (inStreamPhase) {
                const idleMs = Number(options.idleTimeout) || 0;
                logger.error(`上游流空闲超时 (${idleMs}ms): ${url}`);
                const err = new UpstreamIdleTimeout(`Upstream stream idle for ${idleMs}ms`, idleMs);
                if (activeBody && typeof activeBody.destroy === 'function') {
                    activeBody.destroy(err);
                }
                return;
            }
            logger.error(`请求超时 (${requestTimeout}ms): ${url}`);
            if (req.socket) {
                req.socket.destroy();
            }
            req.destroy();
            done(new UpstreamNetworkError(`Request timeout after ${requestTimeout}ms`, 'ETIMEDOUT'));
        });

        req.on('error', (err) => {
            // ECONNRESET / EPIPE 这类错误说明连接已不可用，销毁 socket 是必须的，
            // 否则它会带着坏状态留在 keep-alive 池里，被下一个请求复用后再次报错。
            // 其余错误（DNS 解析、TLS 握手、已 aborted 的清洗动作）不该动 socket：
            // 此时 socket 可能属于别的健康请求，销毁会引发级联 ECONNRESET。
            const socketIsBroken =
                err.code === 'ECONNRESET' ||
                err.code === 'EPIPE' ||
                err.code === 'ECONNABORTED' ||
                err.code === 'ETIMEDOUT';

            if (socketIsBroken && req.socket) {
                req.socket.destroy();
            }

            // 请求已被主动中止（客户端断开 / 超时清理）时，这里的错误是清理动作的副产物，
            // 不是上游故障。降级为 info，避免把正常的中断混进错误日志。
            if (req.destroyed && req.aborted) {
                logger.info(`请求已中止: ${err.message} (code: ${err.code || 'unknown'})`);
            } else {
                logger.error(`请求错误: ${err.message} (code: ${err.code || 'unknown'})`);
            }
            done(err);
        });

        if (options.body) {
            req.write(options.body);
        }

        req.end();
    });
}

/**
 * 读取响应体为字符串
 */
export function readBody(stream, timeout = 120000) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let settled = false;
        let timer = null;

        const cleanup = () => {
            if (timer) clearTimeout(timer);
            stream.off('data', onData);
            stream.off('end', onEnd);
            stream.off('error', onError);
        };
        const done = (err, value) => {
            if (settled) return;
            settled = true;
            cleanup();
            if (err) reject(err);
            else resolve(value);
        };
        const onData = (chunk) => chunks.push(chunk);
        const onEnd = () => {
            const buffer = Buffer.concat(chunks);
            done(null, buffer.toString('utf8'));
        };
        const onError = (err) => done(err);

        if (timeout > 0) {
            timer = setTimeout(() => {
                const err = new UpstreamNetworkError(`Response body timeout after ${timeout}ms`, 'ETIMEDOUT');
                stream.once('error', () => {});
                if (typeof stream.destroy === 'function') stream.destroy(err);
                done(err);
            }, timeout);
        }

        stream.on('data', onData);
        stream.on('end', onEnd);
        stream.on('error', onError);
    });
}

/**
 * 等上游流出「第一块有效内容」，并把已读到的数据原样交回。
 *
 * 为什么需要它
 * ------------
 * 流式代理必须在「首内容到达之前」决定是否可以重试。一旦向客户端 writeHead(200)
 * 并下发了字节，就没法再换号或重连 —— 客户端已经看到 200 了。
 *
 * 但上游的失败有两种形态：
 *   - 建连失败：request 阶段就报错，自然没写头
 *   - **首内容前断流**：已经回了 200 头，但还没吐任何正文就被掐断
 *
 * 第二种最容易出事：如果先 writeHead 再读流，这次失败就只能报错给客户端，
 * 表现为「本轮运行失败 Unhandled stop reason: error」。而实测这类断流是偶发的
 * （出口节点抖动），重试一次通常就过。
 *
 * 本函数在读任何数据之前不做任何承诺：它只是等第一块数据。
 * 拿到就 resolve，把这块数据和流一起交回；上游报错/提前结束则 reject，
 * 让调用方还能走重试路径。
 *
 * @param {Readable} stream - 上游响应体
 * @param {Object} [opts]
 * @param {number} [opts.timeout=45000] - 等首块的超时（首字节已到，这里等的是首个数据块）
 * @returns {Promise<{firstChunk: Buffer, rest: Readable}>} rest 已包含 firstChunk 之外的数据
 */
export function waitForFirstChunk(stream, {timeout = 45000, request = null} = {}) {
    return new Promise((resolve, reject) => {
        let settled = false;
        let timer = null;
        const buffered = [];

        const cleanup = () => {
            if (timer) clearTimeout(timer);
            stream.off('data', onData);
            stream.off('end', onEndTracked);
            stream.off('error', onError);
            stream.off('aborted', onAborted);
            stream.off('close', onClose);
            // 注意：**不要**在这里摘掉 request 的 error 监听。
            // resolve 之后连接仍可能被重置，那时如果没人接 error，Node 会
            // 直接抛 'Unhandled error event' 把进程打死。
            // 由调用方或下面的 resume 逻辑负责长期兜底。
        };
        const finish = (err, value) => {
            if (settled) return;
            settled = true;
            cleanup();
            if (err) reject(err);
            else resolve(value);
        };

        const onData = (chunk) => {
            buffered.push(chunk);
            // 交回「已读到的全部数据」+ 剩余流：调用方用 rest 继续消费，
            // 不会丢字节，也不需要自己 replay
            const firstChunk = Buffer.concat(buffered);
            finish(null, {firstChunk, rest: stream});
        };
        const onEnd = () => {
            // 还没吐任何数据就结束：上游空流，等同失败（不能让客户端看到空 200）
            const err = new UpstreamNetworkError('Upstream stream ended before first content', 'ECONNRESET');
            finish(err);
        };
        const onError = (err) => {
            finish(
                err instanceof UpstreamNetworkError
                    ? err
                    : new UpstreamNetworkError(err.message, err.code || err.errno)
            );
        };
        const onAborted = () => {
            finish(new UpstreamNetworkError('Upstream stream aborted before first content', 'ECONNRESET'));
        };
        // 'close' 是比 'aborted' 更可靠的断流信号：http 响应流在连接被
        // 对端重置时不一定发 aborted，但一定会发 close。没收到 end 就 close
        // 说明是被掐断，不是正常结束。
        let ended = false;
        const onEndTracked = () => {
            ended = true;
            onEnd();
        };
        const onClose = () => {
            if (ended || settled) return;
            finish(new UpstreamNetworkError('Upstream closed before first content', 'ECONNRESET'));
        };
        // **最关键的一个监听**：上游在响应头之后、首块数据之前重置连接时，
        // Node 只会在 ClientRequest 上发 error（ECONNRESET），响应流上一个事件
        // 都不发（实测 confirmed）。只监听流会永远等下去，表现为请求挂死。
        const onRequestError = (err) => {
            finish(
                err instanceof UpstreamNetworkError
                    ? err
                    : new UpstreamNetworkError(err.message, err.code || err.errno)
            );
        };

        if (timeout > 0) {
            timer = setTimeout(() => {
                const err = new UpstreamNetworkError(
                    `Upstream produced no content within ${timeout}ms`,
                    'ETIMEDOUT'
                );
                stream.once('error', () => {});
                if (typeof stream.destroy === 'function') stream.destroy(err);
                finish(err);
            }, timeout);
        }

        stream.on('data', onData);
        stream.on('end', onEndTracked);
        stream.on('error', onError);
        stream.on('aborted', onAborted);
        stream.on('close', onClose);
        if (request) request.on('error', onRequestError);
    });
}

/**
 * 读取响应体为 JSON
 */
export async function readJson(stream) {
    const data = await readBody(stream);

    if (!data || data.trim() === '') {
        logger.error('响应体为空');
        throw new Error('Empty response body - 上游服务返回空响应，可能是 URL 路径错误导致 404');
    }

    try {
        return JSON.parse(data);
    } catch (e) {
        logger.error(`JSON 解析失败，原始数据: "${data.substring(0, 200)}..."`);
        throw new Error(`Invalid JSON response: ${e.message}. Raw data: ${data.substring(0, 100)}`);
    }
}
