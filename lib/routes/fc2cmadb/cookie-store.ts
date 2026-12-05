import { config } from '@/config';
import cache from '@/utils/cache';
import ofetch from '@/utils/ofetch';

const { globalCache } = cache;

/**
 * fc2cmadb 的 Cookie 罐必须跨实例持久化：Vercel 的 serverless 实例内存不共享，
 * 冷启动即丢，而站点每次响应都会轮换 remember_web 令牌。
 *
 * 存储优先级：
 * 1. Upstash Redis 的 REST 接口（Vercel 集成注入 KV_REST_API_URL / KV_REST_API_TOKEN，
 *    或 Upstash 控制台注入 UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN）。
 *    注意这里**不依赖 RSSHub 的 CACHE_TYPE=redis** —— 那个开关会把所有路由的缓存都塞进
 *    Redis，免费额度（50 万命令/月）很快烧光；本模块只在 Cookie 真的发生变化时写一次、
 *    每个冷启动实例读一次，命令消耗可以忽略。
 * 2. 没有 Upstash 凭证（或调用失败）时退回 RSSHub 的 globalCache：自建 Redis 可用，
 *    纯内存模式下则只对当前实例有效。
 */

type RestCredentials = {
    url: string;
    token: string;
};

let credentials: RestCredentials | undefined;
let credentialsResolved = false;
let restCooldownUntil = 0;

const COOLDOWN_MS = 60_000;

function getCredentials(): RestCredentials | undefined {
    if (!credentialsResolved) {
        credentialsResolved = true;
        const url = config.fc2cmadb?.kvUrl?.trim();
        const token = config.fc2cmadb?.kvToken?.trim();
        credentials = url && token ? { url: url.replace(/\/+$/, ''), token } : undefined;
    }
    return credentials;
}

/**
 * 调一次 Upstash REST 接口。
 * 失败（额度用尽、网络错误、凭证失效）后进入 60 秒冷却，
 * 避免每个请求都白等一次超时，同时让路由继续用环境变量种子工作。
 */
async function call(path: string, body?: string): Promise<any> {
    const rest = getCredentials();
    if (!rest || Date.now() < restCooldownUntil) {
        return null;
    }
    try {
        const response = (await ofetch.raw(`${rest.url}${path}`, {
            method: body === undefined ? 'GET' : 'POST',
            ...(body === undefined ? {} : { body }),
            headers: {
                Authorization: `Bearer ${rest.token}`,
                ...(body === undefined ? {} : { 'Content-Type': 'text/plain' }),
            },
            ignoreResponseError: true,
            responseType: 'json',
        })) as { status?: number; _data?: any };

        if (typeof response.status === 'number' && response.status >= 400) {
            restCooldownUntil = Date.now() + COOLDOWN_MS;
            return null;
        }
        return response._data ?? null;
    } catch {
        restCooldownUntil = Date.now() + COOLDOWN_MS;
        return null;
    }
}

export async function readCookie(key: string): Promise<string | undefined> {
    if (getCredentials()) {
        const data = await call(`/get/${encodeURIComponent(key)}`);
        const value = data?.result;
        if (typeof value === 'string' && value.length > 0) {
            return value;
        }
    }
    const stored = await globalCache.get(key);
    return typeof stored === 'string' && stored.length > 0 ? stored : undefined;
}

export async function writeCookie(key: string, value: string, ttlSeconds: number): Promise<void> {
    if (getCredentials()) {
        const data = await call(`/set/${encodeURIComponent(key)}?EX=${ttlSeconds}`, value);
        if (data?.result === 'OK') {
            return;
        }
    }
    // 远程写入不可用时至少写进当前实例内存，同一实例的后续请求仍能复用
    await globalCache.set(key, value, ttlSeconds);
}

const LOCK_KEY = 'fc2cmadb:lock';

/**
 * 让 Cookie 罐的「读 → 请求 → 写」在一段时间内串行化。
 * Vercel 会并发跑多个实例，源站每次响应都会 migrate session 并销毁旧 session id，
 * 两个实例同时拿着同一个 session 去请求，必然有一个被打成游客；一旦那时候
 * remember 令牌也被消耗，罐就彻底死了。所以写回必须排队。
 */
export async function acquireLock(ttlMs = 10_000, waitMs = 3_000): Promise<() => Promise<void>> {
    if (!getCredentials()) {
        return async () => {};
    }
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
        const data = await call(`/set/${encodeURIComponent(LOCK_KEY)}/1?NX=true&PX=${ttlMs}`);
        if (data?.result === 'OK') {
            return async () => {
                await call(`/del/${encodeURIComponent(LOCK_KEY)}`);
            };
        }
        await new Promise((resolve) => setTimeout(resolve, 150));
    }
    // 抢不到锁就别死等，直接放行（丢一次会话比整个请求超时好）
    return async () => {};
}

/** 供诊断接口使用：Upstash 凭证是否注入、能否连通 */
export async function kvStatus(): Promise<{ configured: boolean; ping: string }> {
    if (!getCredentials()) {
        return { configured: false, ping: 'no-credentials' };
    }
    const data = await call('/ping');
    return { configured: true, ping: typeof data?.result === 'string' ? data.result : 'unreachable' };
}

export async function deleteCookie(key: string): Promise<void> {
    if (getCredentials()) {
        const data = await call(`/del/${encodeURIComponent(key)}`);
        if (data) {
            return;
        }
    }
    await globalCache.set(key, '', 1);
}
