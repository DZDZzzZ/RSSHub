import type { Context } from 'hono';

import { config } from '@/config';
import ConfigNotFoundError from '@/errors/types/config-not-found';
import type { DataItem } from '@/types';
import ofetch from '@/utils/ofetch';
import { parseDate } from '@/utils/parse-date';

export const baseUrl = 'https://fc2cmadb.com';

type InertiaPage = {
    component: string;
    props: Record<string, any>;
    url: string;
    version: string;
};

type Article = {
    title: string;
    video_id: number | string;
    image_url?: string | null;
    release_date?: string | null;
    created_at?: string | null;
    duration?: string | null;
    censored?: string | null;
    writer?: { name?: string; slug?: string } | null;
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

function buildHeaders(extra: Record<string, string> = {}): Record<string, string> {
    const headers: Record<string, string> = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Accept-Language': 'ja,en;q=0.9',
        ...extra,
    };
    const cookie = config.fc2cmadb?.cookie;
    if (cookie) {
        headers.Cookie = cookie;
    }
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
            throw new ConfigNotFoundError('fc2cmadb 演员页需要登录。请配置环境变量 FC2CMADB_COOKIE（登录后浏览器中的 Cookie 字符串），详情见部署文档。');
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
        // 先取首屏拿 version，再局部重载拿 articles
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

/** 把文章列表转换成 RSS item，并按 limit 截断 */
export function toItems(articles: Article[], limit: number): DataItem[] {
    return articles.slice(0, limit).map((article) => {
        const link = `${baseUrl}/articles/${article.video_id}`;
        const item: DataItem = {
            title: article.title,
            link,
            guid: link,
            pubDate: parseDate(article.release_date ?? article.created_at ?? ''),
        };
        const descriptionParts: string[] = [];
        if (article.writer?.name) {
            descriptionParts.push(`片商：${article.writer.name}`);
        }
        if (article.duration) {
            descriptionParts.push(`时长：${article.duration}`);
        }
        if (article.censored) {
            descriptionParts.push(`码别：${article.censored}`);
        }
        descriptionParts.push(`作品 ID：${article.video_id}`);
        if (article.image_url) {
            descriptionParts.push(`<br><img src="${article.image_url}" alt="${article.title.replace(/"/g, '&quot;')}" style="max-width:276px;">`);
        }
        item.description = descriptionParts.join('<br>');
        return item;
    });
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
        throw new ConfigNotFoundError('fc2cmadb 演员页需要登录。请配置环境变量 FC2CMADB_COOKIE（登录后浏览器中的 Cookie 字符串），详情见部署文档。');
    }
    return cookie;
}

export function ctxLimit(ctx: Context, fallback: number): number {
    return resolveLimit(ctx.req.query('limit'), fallback);
}
