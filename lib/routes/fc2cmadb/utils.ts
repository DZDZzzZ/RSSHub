import { createHash } from 'node:crypto';

import type { Context } from 'hono';
import pMap from 'p-map';

import { config } from '@/config';
import ConfigNotFoundError from '@/errors/types/config-not-found';
import type { DataItem } from '@/types';
import ofetch from '@/utils/ofetch';
import { parseDate } from '@/utils/time';

import { acquireLock, deleteCookie, kvStatus, readCookie, writeCookie } from './cookie-store';

export const baseUrl = 'https://fc2cmadb.com';

const AGE_COOKIE = 'ageVerified=true';
const REMEMBER_WEB_KEY = 'remember_web_59ba36addc2b2f9401580f014c7f58ea4e30989d';
const COOKIE_CACHE_KEY = 'fc2cmadb:cookie';
const COOKIE_CACHE_TTL = 30 * 24 * 60 * 60;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

type InertiaPage = {
    component: string;
    props: Record<string, any>;
    url: string;
    version: string;
};

type Article = {
    title?: string;
    video_id: number | string;
    image_url?: string | null;
    release_date?: string | null;
    created_at?: string | null;
    duration?: string | null;
    censored?: string | null;
    writer?: { name?: string; slug?: string } | null;
    tags?: Array<{ name?: string }> | null;
};

type Actress = {
    id?: number;
    name?: string;
    alias_name?: string | null;
};

type ArticlePaginator = {
    data: Article[];
    current_page?: number;
    last_page?: number;
    next_page_url?: string | null;
    prev_page_url?: string | null;
    next_cursor?: string | null;
    total?: number;
};

export function resolveLimit(raw: string | undefined, fallback: number): number {
    const parsed = raw ? Number.parseInt(raw, 10) : Number.NaN;
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * 环境变量里填的东西有三种可能，统一归一成一个 Cookie 串作为「种子」：
 * - 未配置：只有 ageVerified=true（列表页/详情页匿名可读）
 * - remember_web 令牌值：自动补齐 ageVerified 与固定键名
 * - 完整 Cookie 串：补齐 ageVerified 后原样使用
 */
function buildSeedCookie(raw?: string): string {
    if (!raw) {
        return AGE_COOKIE;
    }
    const value = raw.trim();
    if (!value) {
        return AGE_COOKIE;
    }
    if (/ageVerified=|remember_web|fc2cmadb-session|XSRF-TOKEN|cf_clearance/.test(value)) {
        return /ageVerified/.test(value) ? value : `${AGE_COOKIE}; ${value}`;
    }
    return `${AGE_COOKIE}; ${REMEMBER_WEB_KEY}=${value}`;
}

/**
 * 查询串里的种子需要还原：URL 里裸写的 `+` 会被解码成空格，而 base64 里的 `+`
 * 恰好是合法字符。按 `;` 分段、每段内把空格还原成 `+`、再用 `; ` 拼回，
 * 这样整串 Cookie 的段间空格不会被误伤（否则 `; ` 会变成 `;+`，键名前面多出一个 `+`，
 * 服务端就认不出 remember_web，直接按游客返回 403）。
 */
function normalizeSeed(raw: string): string {
    return raw
        .split(';')
        .map((piece) => piece.trim().replaceAll(' ', '+'))
        .filter(Boolean)
        .join('; ');
}

function parseJar(raw: string): Map<string, string> {
    const jar = new Map<string, string>();
    for (const piece of raw.split(';')) {
        const index = piece.indexOf('=');
        if (index > 0) {
            jar.set(piece.slice(0, index).trim(), piece.slice(index + 1).trim());
        }
    }
    return jar;
}

function serializeJar(jar: Map<string, string>): string {
    return [...jar.entries()]
        .filter(([, value]) => value !== '')
        .map(([name, value]) => `${name}=${value}`)
        .join('; ');
}

/**
 * 把响应头里的 Set-Cookie 合并进当前 Cookie 罐。
 * 站点每次响应都会换发新的 session / remember_web，浏览器就是靠这一步保持登录的。
 */
function mergeSetCookie(base: string, setCookies: string[]): string {
    const jar = parseJar(base);
    for (const raw of setCookies) {
        const pair = raw.split(';')[0];
        const index = pair.indexOf('=');
        if (index <= 0) {
            continue;
        }
        const name = pair.slice(0, index).trim();
        const value = pair.slice(index + 1).trim();
        if (!name) {
            continue;
        }
        const expired = /\bmax-age=0\b/i.test(raw) || /expires=thu,\s*01\s*jan\s*1970/i.test(raw);
        if (expired || value === '') {
            jar.delete(name);
        } else {
            jar.set(name, value);
        }
    }
    return serializeJar(jar);
}

let cachedCookie: string | undefined;

async function currentCookie(): Promise<string> {
    if (cachedCookie) {
        return cachedCookie;
    }
    try {
        const stored = await readCookie(COOKIE_CACHE_KEY);
        if (stored) {
            cachedCookie = stored;
            return stored;
        }
    } catch {
        // 缓存不可用时退回环境变量种子
    }
    cachedCookie = buildSeedCookie(config.fc2cmadb?.cookie);
    return cachedCookie;
}

async function persistCookie(cookie: string): Promise<void> {
    cachedCookie = cookie;
    try {
        await writeCookie(COOKIE_CACHE_KEY, cookie, COOKIE_CACHE_TTL);
    } catch {
        // 写缓存失败不影响本次请求
    }
}

/** 清掉缓存里的 Cookie，退回环境变量种子（用于种子换新后立刻生效） */
async function resetCookie(): Promise<void> {
    cachedCookie = buildSeedCookie(config.fc2cmadb?.cookie);
    try {
        await deleteCookie(COOKIE_CACHE_KEY);
    } catch {
        // ignore
    }
}

function setCookieHeaders(headers: Headers): string[] {
    const withGetter = headers as Headers & { getSetCookie?: () => string[] };
    if (typeof withGetter.getSetCookie === 'function') {
        return withGetter.getSetCookie();
    }
    const single = headers.get('set-cookie');
    return single ? [single] : [];
}

type RawResponse = {
    status: number;
    headers: Headers;
    _data?: unknown;
};

/**
 * 统一请求入口：带上当前 Cookie，响应后把服务器换发的新 Cookie 存回去。
 * 这是「像浏览器一样自我续期」的关键一步。
 */
async function requestRaw(url: string, extraHeaders: Record<string, string> = {}, options: { anonymous?: boolean } = {}): Promise<RawResponse> {
    // 详情页这类不需要登录的请求，一律只带 ageVerified，
    // 既不碰登录态，也不会把源站新发的游客 session 写进罐里（那是把有效会话挤掉的主因）。
    if (options.anonymous) {
        return (await ofetch.raw(url, {
            responseType: 'text',
            ignoreResponseError: true,
            headers: {
                'User-Agent': UA,
                'Accept-Language': 'ja,en;q=0.9',
                Cookie: AGE_COOKIE,
                ...extraHeaders,
            },
        })) as unknown as RawResponse;
    }

    const release = await acquireLock();
    try {
        const cookie = await currentCookie();
        const response = (await ofetch.raw(url, {
            responseType: 'text',
            ignoreResponseError: true,
            headers: {
                'User-Agent': UA,
                'Accept-Language': 'ja,en;q=0.9',
                Cookie: cookie,
                ...extraHeaders,
            },
        })) as unknown as RawResponse;

        // 只在成功响应时把新 Cookie 写回：403 那种是源站给游客新建的 session，
        // 写进去会把手里有效的会话挤掉，越救越死。
        const setCookies = setCookieHeaders(response.headers);
        if (response.status >= 200 && response.status < 300 && setCookies.length > 0) {
            const merged = mergeSetCookie(cookie, setCookies);
            if (merged !== cookie) {
                await persistCookie(merged);
            }
        }
        return response;
    } finally {
        await release();
    }
}

function bodyText(response: RawResponse): string {
    return typeof response._data === 'string' ? response._data : '';
}

function parseInertiaBody(text: string, context: string): InertiaPage {
    const match = text.match(/<script data-page="app" type="application\/json">([\s\S]*?)<\/script>/);
    if (!match) {
        throw new Error(`无法从 ${context} 解析 Inertia 页面数据`);
    }
    return JSON.parse(match[1]) as InertiaPage;
}

/** 抓取普通页面，返回 Inertia 的 data-page JSON */
async function fetchPageData(url: string, cookieRequired = false, retried = false, anonymous = false): Promise<InertiaPage> {
    const response = await requestRaw(url, {}, { anonymous });

    if (response.status === 403) {
        const hasCredential = (await currentCookie()) !== AGE_COOKIE;
        if (hasCredential && !retried) {
            await resetCookie();
            return fetchPageData(url, cookieRequired, true);
        }
        if (cookieRequired) {
            throw new ConfigNotFoundError(
                'fc2cmadb 演员页返回 403：登录态已失效。请重新登录源站，复制 remember_web_... 的 Value 更新 FC2CMADB_COOKIE 并重新部署；若已配置 Redis，路由会在拿到有效种子后自动续期，无需再次手动更新。'
            );
        }
        throw new Error(`访问 ${url} 被拒绝（403）`);
    }

    const page = parseInertiaBody(bodyText(response), url);
    if (page?.component === 'Error' && page?.props?.status === 403) {
        if (cookieRequired) {
            throw new ConfigNotFoundError('fc2cmadb 演员页返回 403：登录态已失效，请更新 FC2CMADB_COOKIE。');
        }
        throw new Error(`访问 ${url} 被拒绝（403）`);
    }
    return page;
}

/**
 * 获取文章分页数据。
 * - writer/actress 页的 articles 是 Inertia deferred prop，首屏 HTML 不含它，
 *   需要用同一 URL + X-Inertia 局部重载请求。
 * - tag 页的 articles 首屏就有，直接读 data-page。
 */
export async function fetchArticles(
    url: string,
    options: {
        lazy?: boolean;
        component?: string;
        cookieRequired?: boolean;
        anonymous?: boolean;
        query?: Record<string, string>;
    } = {}
): Promise<{ articles: ArticlePaginator; page: InertiaPage }> {
    const { lazy = false, component, cookieRequired = false, anonymous = false, query } = options;
    const targetUrl = query ? `${url}?${new URLSearchParams(query).toString()}` : url;

    let page: InertiaPage;
    if (lazy) {
        const seed = await fetchPageData(url, cookieRequired, false, anonymous);
        const response = await requestRaw(
            targetUrl,
            {
                'X-Inertia': 'true',
                'X-Inertia-Version': seed.version,
                'X-Inertia-Partial-Component': component ?? seed.component,
                'X-Inertia-Partial-Data': 'articles',
                Accept: 'application/json',
            },
            { anonymous }
        );
        const text = bodyText(response);
        try {
            const partial = JSON.parse(text) as InertiaPage;
            // 局部重载只回 articles，actress 等首屏 prop 会丢，用首屏那份补回来
            page = { ...partial, props: { ...seed.props, ...partial.props } };
        } catch {
            throw new Error(`未能从 ${targetUrl} 获取文章列表（HTTP ${response.status}，返回内容不是 JSON）`);
        }
    } else {
        page = await fetchPageData(targetUrl, cookieRequired);
    }

    const articles = page?.props?.articles as ArticlePaginator | undefined;
    if (!articles || !Array.isArray(articles.data)) {
        throw new Error(`未能从 ${targetUrl} 获取文章列表`);
    }
    return { articles, page };
}

/**
 * 抓取单部影片详情。
 * 详情页首屏含 article；actresses 是 deferred prop，需局部重载获取（匿名即可）。
 */
async function fetchArticleDetail(videoId: number | string): Promise<{ article: Article; actresses: Actress[] }> {
    const url = `${baseUrl}/articles/${videoId}`;
    const seed = await fetchPageData(url, false, false, true);
    const article = (seed.props.article ?? { video_id: videoId }) as Article;

    let actresses: Actress[] = [];
    try {
        const response = await requestRaw(
            url,
            {
                'X-Inertia': 'true',
                'X-Inertia-Version': seed.version,
                'X-Inertia-Partial-Component': 'Articles/Show',
                'X-Inertia-Partial-Data': 'actresses',
                Accept: 'application/json',
            },
            { anonymous: true }
        );
        const page = JSON.parse(bodyText(response)) as InertiaPage;
        const raw = page?.props?.actresses;
        if (Array.isArray(raw)) {
            actresses = raw as Actress[];
        }
    } catch {
        // 演员信息拿不到不影响主流程
    }

    return { article, actresses };
}

function buildItem(article: Article, actresses: Actress[]): DataItem {
    const videoId = article.video_id;
    const link = `${baseUrl}/articles/${videoId}`;
    const item: DataItem = {
        title: `FC2-PPV-${videoId} ${article.title ?? ''}`.trim(),
        link,
        guid: link,
        pubDate: parseDate(article.release_date ?? article.created_at ?? ''),
    };

    const tagNames = (article.tags ?? []).map((tag) => tag.name).filter(Boolean);
    const actressNames = actresses.map((actress) => actress.name).filter(Boolean);
    const lines = [
        `ID：\t${videoId}`,
        `販売者：\t${article.writer?.name ?? ''}`,
        `女優：\t${actressNames.join(' ')}`,
        `モザイク：\t${article.censored ?? ''}`,
        `販売日：\t${article.release_date ?? ''}`,
        `収録時間：\t${article.duration ?? ''}`,
        `タグ：\t${tagNames.join(' ')}`,
        `リンク：\thttps://adult.contents.fc2.com/article/${videoId}/`,
    ];
    if (article.image_url) {
        lines.push(`<img src="${article.image_url}" alt="FC2-PPV-${videoId}" style="max-width:276px;">`);
    }
    item.description = lines.join('<br>');
    return item;
}

/** 把文章列表转换成 RSS item：分批抓详情、边抓边筛，凑满 limit 条为止 */
export async function toItems(articles: Article[], limit: number, exclude: string[] = []): Promise<DataItem[]> {
    const queue = articles.slice();
    const items: DataItem[] = [];
    // 详情页的标签比列表页全，这里筛掉的会比列表阶段更多，所以要留出候选余量
    let budget = Math.max(limit, Math.min(queue.length, limit * 2));

    while (items.length < limit && queue.length > 0 && budget > 0) {
        // 多取两条做冗余，避免筛掉之后每轮只推进一条、白跑一趟
        const take = Math.min(queue.length, Math.max(1, limit - items.length + 2), budget);
        const batch = queue.splice(0, take);
        budget -= take;

        const details = await pMap(
            batch,
            async (article) => {
                try {
                    return await fetchArticleDetail(article.video_id);
                } catch {
                    // 详情抓取失败时退回列表页已有信息
                    return { article, actresses: [] as Actress[] };
                }
            },
            { concurrency: 5 }
        );

        for (const { article, actresses } of details) {
            if (isExcluded(article, actresses, exclude)) {
                continue;
            }
            items.push(buildItem(article, actresses));
            if (items.length >= limit) {
                break;
            }
        }
    }

    return items;
}

// 屏蔽词过滤后需要往回翻页补齐条数，给个上限防止一屏全是屏蔽词时把源站翻穿
const MAX_PAGES = 8;

/** 根据分页器计算并抓取后续页，直到候选数达标或没有下一页 */
export async function collectArticles(
    first: ArticlePaginator,
    fetchMore: (query: Record<string, string>) => Promise<ArticlePaginator>,
    limit: number,
    exclude: string[] = []
): Promise<Article[]> {
    // 列表页已带标题/販売者/タグ，命中屏蔽词的作品直接跳过，连详情页都不抓
    const seen = new Set<string>();
    const keep = (articles: Article[]) =>
        articles.filter((article) => {
            const key = String(article.video_id);
            if (seen.has(key) || isExcluded(article, [], exclude)) {
                return false;
            }
            seen.add(key);
            return true;
        });

    // 开了屏蔽词就多备一些候选，详情页再筛一轮才不至于比 limit 少
    const target = exclude.length > 0 ? limit * 2 : limit;
    const collected = keep(first.data);
    let paginator = first;
    let pages = 1;

    while (collected.length < target && pages < MAX_PAGES) {
        let query: Record<string, string> | null = null;
        if (paginator.next_cursor) {
            query = { cursor: paginator.next_cursor };
        } else if (paginator.next_page_url) {
            try {
                const next = new URL(paginator.next_page_url);
                query = Object.fromEntries(next.searchParams.entries());
            } catch {
                query = null;
            }
        }
        if (!query) {
            break;
        }
        const nextPage = await fetchMore(query);
        if (!nextPage.data?.length) {
            break;
        }
        collected.push(...keep(nextPage.data));
        paginator = nextPage;
        pages += 1;
        if (paginator.current_page && paginator.last_page && paginator.current_page >= paginator.last_page) {
            break;
        }
    }

    return collected.slice(0, target);
}

/**
 * 校验演员路由可用的凭证。
 * 优先用 Redis 里自动续期的 Cookie，其次才是环境变量种子——
 * 这样只要种子曾经有效过一次，之后就不再依赖环境变量。
 */
export async function requireCookie(): Promise<void> {
    const cookie = await currentCookie();
    if (!cookie || cookie === AGE_COOKIE) {
        throw new ConfigNotFoundError(
            '未检测到可用的 fc2cmadb 登录态（演员路由需要登录）。请在 Vercel 项目 Settings > Environment Variables 添加 FC2CMADB_COOKIE（值为浏览器里的 remember_web 令牌），勾选 Production 后重新部署；若已在 Vercel Storage 里装了 Upstash Redis，路由拿到一次有效种子后会自动续期，无需再手动更新。'
        );
    }
}

export function ctxLimit(ctx: Context, fallback: number): number {
    return resolveLimit(ctx.req.query('limit'), fallback);
}

/**
 * 屏蔽关键词：命中任意一个就把该作品从 feed 里去掉。
 * 支持环境变量 `FC2CMADB_EXCLUDE`（长期生效，所有路由共用）与查询参数 `?exclude=`
 * （临时追加），用 `|`、逗号或换行分隔；大小写不敏感，按「包含」匹配。
 */
const KEYWORD_SEPARATOR = /[|,\n]/;

function splitKeywords(raw?: string): string[] {
    return (raw ?? '')
        .split(KEYWORD_SEPARATOR)
        .map((keyword) => keyword.trim().toLowerCase())
        .filter(Boolean);
}

export function excludeKeywords(ctx: Context): string[] {
    return [...new Set([...splitKeywords(config.fc2cmadb?.exclude), ...splitKeywords(ctx.req.query('exclude'))])];
}

/** 命中屏蔽词返回 true；参与匹配的字段：标题、販売者、タグ、女優 */
function isExcluded(article: Article, actresses: Actress[], keywords: string[]): boolean {
    if (keywords.length === 0) {
        return false;
    }
    const text = [
        article.title ?? '',
        article.writer?.name ?? '',
        ...(article.tags ?? []).map((tag) => tag.name ?? ''),
        ...actresses.map((actress) => actress.name ?? ''),
    ]
        .join('\n')
        .toLowerCase();
    return keywords.some((keyword) => text.includes(keyword));
}

function sha8(value: string): string {
    return createHash('sha256').update(value).digest('hex').slice(0, 8);
}

/**
 * 诊断接口（?debug=1）：一次性把「种子是否有效、缓存里有什么、Upstash 是否连通」摊开，
 * 避免在黑箱里反复试。不会输出令牌本身，只给长度与哈希前缀。
 * 种子有效时顺手把换发的新 Cookie 存进罐，相当于完成首次续期。
 */
export async function diagnose(pagePath = 'actresses/11713', seedOverride?: string): Promise<Record<string, any>> {
    // 允许直接用 ?seed=<令牌> 试跑一枚候选令牌，免去「改环境变量 + 重新部署」这一轮
    const override = seedOverride ? buildSeedCookie(normalizeSeed(seedOverride)) : undefined;
    const seed = override ?? buildSeedCookie(config.fc2cmadb?.cookie);
    const seedPresent = seed !== AGE_COOKIE;

    let cached: string | undefined;
    try {
        cached = await readCookie(COOKIE_CACHE_KEY);
    } catch {
        cached = undefined;
    }

    const kv = await kvStatus();

    let upstream = 0;
    let rotated: string[] = [];
    try {
        const response = (await ofetch.raw(`${baseUrl}/${pagePath}`, {
            responseType: 'text',
            ignoreResponseError: true,
            headers: {
                'User-Agent': UA,
                'Accept-Language': 'ja,en;q=0.9',
                Cookie: seed,
            },
        })) as unknown as RawResponse;
        upstream = response.status;
        const setCookies = setCookieHeaders(response.headers);
        rotated = setCookies.map((item) => item.split('=')[0].trim());
        // 只要源站给了 200，就把「种子 + 新下发的 session/XSRF」写进罐里。
        // 实测恢复登录时站点并不会换发 remember_web，所以不能只在换发时才落盘，
        // 否则罐里永远留着旧的 session，普通路由仍旧 403。
        if (response.status === 200) {
            const merged = mergeSetCookie(seed, setCookies);
            if (merged !== seed) {
                await persistCookie(merged);
            }
        }
    } catch (error: any) {
        return { kv, error: error?.message ?? String(error) };
    }

    return {
        upstream,
        testedSeedFrom: override ? 'query(?seed=)' : 'env(FC2CMADB_COOKIE)',
        rememberWebRotated: rotated.includes(REMEMBER_WEB_KEY),
        setCookieNames: rotated,
        testedSeed: seedPresent ? { length: seed.length, sha8: sha8(seed) } : 'missing',
        cachedJar: cached ? { length: cached.length, sha8: sha8(cached), hasRemember: cached.includes(REMEMBER_WEB_KEY) } : null,
        kv,
        verdict:
            upstream === 200
                ? '令牌有效，Cookie 罐已写入（含源站新下发的 session），普通路由现在就能用'
                : upstream === 403
                  ? '令牌被判无效（403）：要么已作废，要么登录时没勾「记住我」'
                  : `源站返回 ${upstream}`,
    };
}
