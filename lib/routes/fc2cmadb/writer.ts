import type { Context } from 'hono';

import type { Data, Route } from '@/types';

import { baseUrl, collectArticles, ctxLimit, excludeKeywords, fetchArticles, toItems } from './utils';

const defaultLimit = 30;

export const route: Route = {
    path: '/writer/:slug',
    name: '片商作品',
    maintainers: ['DZDZzzZ'],
    example: '/fc2cmadb/writer/sangou',
    parameters: { slug: '片商标识，即网址 /writers/ 后的一段，例如 sangou' },
    handler,
    categories: ['multimedia'],
    description: `订阅某个片商（writers）的最新作品。每条 item 会抓取影片详情页，包含 ID、販売者、女優、モザイク、販売日、収録時間、タグ 等日文原始字段。源站列表通过 Inertia 延迟加载，本路由已处理。可用通用参数 \`?limit=\` 调整条数。\n\n**屏蔽关键词**：在地址后加 \`?exclude=关键词1|关键词2\`，标题、販売者、タグ、女優 任一字段命中即剔除该作品（大小写不敏感，支持逗号分隔）。想长期生效就配环境变量 \`FC2CMADB_EXCLUDE\`（用 \`|\` 或逗号分隔），三条路由共用同一份名单；查询参数会在它基础上临时追加。剔除后条数不足时会自动多翻一页补齐（最多 8 页），也可以直接加大 \`?limit=\`。`,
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
    const exclude = excludeKeywords(ctx);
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
    }, limit, exclude);

    return {
        title: `FC2CMADB - ${writerName} 作品`,
        link: url,
        description: `FC2CMADB 片商 ${writerName} 的最新作品`,
        item: await toItems(all, limit, exclude),
    };
}
