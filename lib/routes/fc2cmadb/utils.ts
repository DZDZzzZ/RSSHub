import type { Context } from 'hono';
import pMap from 'p-map';

import { config } from '@/config';
import ConfigNotFoundError from '@/errors/types/config-not-found';
import type { DataItem } from '@/types';
import ofetch from '@/utils/ofetch';
import { parseDate } from '@/utils/time';

export const baseUrl = 'https://fc2cmadb.com';

const AGE_COOKIE = 'ageVerified=true';
const REMEMBER_WEB_KEY = 'remember_web_59ba36addc2b2f9401580f014c7f58ea4e30989d';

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
 * 组装 Cookie。
 * - 未配置：仅带 ageVerified=true（详情页/列表页匿名可读）
 * - 配置的是 remember_web 令牌值：自动补 ageVerified 与固定键名
 * - 配置的是完整 Cookie 串：补齐 ageVerified 后原样使用
 */
function buildCookie(raw?: string): string {
    if (!raw) {
        return AGE_COOKIE;
    }
    const value = raw.trim();
    if (/ageVerified=|remember_web|fc2cmadb-session|XSRF-TOKEN|cf_clearance/.test(value)) {
        return value.includes('ageVerified') ? value : `${AGE_COOKIE}; ${value}`;
    }
    return `${AGE_COOKIE}; ${REMEMBER_WEB_KEY}=${value}`;
}

function buildHeaders(extra: Record<string, string> = {}): Record<string, string> {
    const headers: Record<string, string> = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Accept-Language': 'ja,en;q=0.9',
        Cookie: buildCookie(config.fc2cmadb?.cookie),
        ...extra,
    };
    return headers;
}

/** 抓取普通页面，返回 Inertia 的 data-page JSON */
async function fetchPageData(url: string, cookieRequired = false): Promise<InertiaPage> {
    const response = await ofetch<string>(url, {
        headers: buildHeaders(),
        responseType: 'text',
    });
    const match = response.match(/<script data-page="app" type="application\/json">([\s\S]*?)<\/script>/);
    if (!match) {
        throw new Error(`无法从 ${url} 解析 Inertia 页面数据`);
    }
    const page = JSON.parse(match[1]) as InertiaPage;
    if (page?.component === 'Error' && page?.props?.status === 403) {
        if (cookieRequired) {
            throw new ConfigNotFoundError('fc2cmadb 演员页返回 403：所提供的 FC2CMADB_COOKIE 令牌无效或已过期。请重新登录源站、复制 remember_web 令牌值并更新环境变量（改动后需重新部署）。');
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
        query?: Record<string, string>;
    } = {}
): Promise<{ articles: ArticlePaginator; page: InertiaPage }> {
    const { lazy = false, component, cookieRequired = false, query } = options;
    const targetUrl = query ? `${url}?${new URLSearchParams(query).toString()}` : url;

    let page: InertiaPage;
    if (lazy) {
        const seed = await fetchPageData(url, cookieRequired);
        page = await ofetch<InertiaPage>(targetUrl, {
            headers: buildHeaders({
                'X-Inertia': 'true',
                'X-Inertia-Version': seed.version,
                'X-Inertia-Partial-Component': component ?? seed.component,
                'X-Inertia-Partial-Data': 'articles',
            }),
        });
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
    const seed = await fetchPageData(url);
    const article = (seed.props.article ?? { video_id: videoId }) as Article;

    let actresses: Actress[] = [];
    try {
        const page = await ofetch<InertiaPage>(url, {
            headers: buildHeaders({
                'X-Inertia': 'true',
                'X-Inertia-Version': seed.version,
                'X-Inertia-Partial-Component': 'Articles/Show',
                'X-Inertia-Partial-Data': 'actresses',
            }),
        });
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

/** 把文章列表转换成 RSS item：逐部抓取详情，按 limit 截断，限量并发 */
export async function toItems(articles: Article[], limit: number): Promise<DataItem[]> {
    const picked = articles.slice(0, limit);
    const details = await pMap(
        picked,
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
    return details.map(({ article, actresses }) => buildItem(article, actresses));
}

/** 根据分页器计算并抓取后续页，直到达到 limit 或没有下一页 */
export async function collectArticles(
    first: ArticlePaginator,
    fetchMore: (query: Record<string, string>) => Promise<ArticlePaginator>,
    limit: number
): Promise<Article[]> {
    const collected = [...first.data];
    let paginator = first;

    while (collected.length < limit) {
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
        collected.push(...nextPage.data);
        paginator = nextPage;
        if (paginator.current_page && paginator.last_page && paginator.current_page >= paginator.last_page) {
            break;
        }
    }

    return collected.slice(0, limit);
}

export function requireCookie(): string {
    const cookie = config.fc2cmadb?.cookie;
    if (!cookie) {
        throw new ConfigNotFoundError('未检测到 FC2CMADB_COOKIE 环境变量，演员路由不可用。请在 Vercel 项目 Settings > Environment Variables 添加该变量（值为 remember_web 令牌），确保勾选 Production 环境并重新部署。');
    }
    return cookie;
}

export function ctxLimit(ctx: Context, fallback: number): number {
    return resolveLimit(ctx.req.query('limit'), fallback);
}
