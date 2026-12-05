import type { Context } from 'hono';

import type { Data, Route } from '@/types';

import { baseUrl, collectArticles, ctxLimit, fetchArticles, toItems } from './utils';

const defaultLimit = 30;

export const route: Route = {
    path: '/tag/:tag',
    name: '类型作品',
    maintainers: ['DZDZzzZ'],
    example: '/fc2cmadb/tag/ハメ撮り',
    parameters: { tag: '类型标签名，例如 ハメ撮り（中文/日文均可，会自动编码）' },
    handler,
    categories: ['multimedia'],
    description: `订阅某个类型标签（tags）的最新作品。每条 item 会抓取影片详情页，包含 ID、販売者、女優、モザイク、販売日、収録時間、タグ 等日文原始字段。源站首屏即带文章数据，按 cursor 翻页。可用通用参数 \`?limit=\` 调整条数。`,
    radar: [
        {
            source: ['fc2cmadb.com/tags/:tag'],
            target: '/tag/:tag',
        },
    ],
    features: {
        nsfw: true,
    },
};

async function handler(ctx: Context): Promise<Data> {
    const tag = ctx.req.param('tag') ?? '';
    const limit = ctxLimit(ctx, defaultLimit);
    const encodedTag = encodeURIComponent(tag);
    const url = `${baseUrl}/tags/${encodedTag}`;

    const { articles, page } = await fetchArticles(url, { anonymous: true });
    const tagName = (page.props.tag_name as string) ?? tag;

    const all = await collectArticles(articles, async (query) => {
        const result = await fetchArticles(url, { query, anonymous: true });
        return result.articles;
    }, limit);

    return {
        title: `FC2CMADB - ${tagName} 类型作品`,
        link: url,
        description: `FC2CMADB ${tagName} 类型的最新作品`,
        item: await toItems(all, limit),
    };
}
