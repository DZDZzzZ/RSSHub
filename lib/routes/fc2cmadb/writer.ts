import type { Context } from 'hono';

import type { Data, Route } from '@/types';

import { baseUrl, collectArticles, ctxLimit, fetchArticles, toItems } from './utils';

const defaultLimit = 30;

export const route: Route = {
    path: '/writer/:slug',
    name: '片商作品',
    maintainers: ['DZDZzzZ'],
    example: '/fc2cmadb/writer/sangou',
    parameters: { slug: '片商标识，即网址 /writers/ 后的一段，例如 sangou' },
    handler,
    categories: ['multimedia'],
    description: `订阅某个片商（writers）的最新作品。每条 item 会抓取影片详情页，包含 ID、販売者、女優、モザイク、販売日、収録時間、タグ 等日文原始字段。源站列表通过 Inertia 延迟加载，本路由已处理。可用通用参数 \`?limit=\` 调整条数。`,
    radar: [
        {
            source: ['fc2cmadb.com/writers/:slug'],
            target: '/writer/:slug',
        },
    ],
    features: {
        nsfw: true,
    },
};

async function handler(ctx: Context): Promise<Data> {
    const slug = ctx.req.param('slug') ?? '';
    const limit = ctxLimit(ctx, defaultLimit);
    const url = `${baseUrl}/writers/${slug}`;

    const { articles, page } = await fetchArticles(url, {
        lazy: true,
        component: 'Writers/Show',
        anonymous: true,
    });
    const writer = page.props.writer ?? { name: slug, slug };
    const writerName = writer.name ?? slug;

    const all = await collectArticles(articles, async (query) => {
        const result = await fetchArticles(url, {
            lazy: true,
            component: 'Writers/Show',
            query,
            anonymous: true,
        });
        return result.articles;
    }, limit);

    return {
        title: `FC2CMADB - ${writerName} 作品`,
        link: url,
        description: `FC2CMADB 片商 ${writerName} 的最新作品`,
        item: await toItems(all, limit),
    };
}
