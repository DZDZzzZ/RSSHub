import type { Context } from 'hono';

import type { Data, Route } from '@/types';

import { baseUrl, collectArticles, ctxLimit, fetchArticles, requireCookie, toItems } from './utils';

const defaultLimit = 30;

export const route: Route = {
    path: '/actress/:id',
    name: '演员作品',
    maintainers: ['DZDZzzZ'],
    example: '/fc2cmadb/actress/11713',
    parameters: { id: '演员 ID，即网址 /actresses/ 后的数字，例如 11713' },
    handler,
    categories: ['multimedia'],
    description: `订阅某位演员（actresses）的最新作品。

:::warning
源站演员页对未登录访客一律返回 403，因此**必须**自建并配置登录后的 Cookie：
1. 浏览器登录 fc2cmadb.com（勾选「记住我」）；
2. 打开开发者工具 → Network → 刷新演员页 → 随便一个请求 → 复制请求头里的 Cookie；
3. 配置环境变量 \`FC2CMADB_COOKIE\` 为该 Cookie 字符串，重启 RSSHub。

实测**最小可用组合**是 \`ageVerified=true\` + \`remember_web_...\`（Laravel 记住我令牌，长期有效）。\`cf_clearance\` 与 \`XSRF-TOKEN\` 并非必需，可直接删掉；\`fc2cmadb-session\` 会过期，不建议单独依赖。

可用通用参数 \`?limit=\` 调整条数。
:::`,
    radar: [
        {
            source: ['fc2cmadb.com/actresses/:id'],
            target: '/actress/:id',
        },
    ],
    features: {
        nsfw: true,
        requireConfig: [
            {
                name: 'FC2CMADB_COOKIE',
                description: '登录 fc2cmadb.com 后浏览器请求头中的完整 Cookie 字符串。源站演员页对未登录访客返回 403。',
            },
        ],
    },
};

async function handler(ctx: Context): Promise<Data> {
    requireCookie();
    const id = ctx.req.param('id');
    const limit = ctxLimit(ctx, defaultLimit);
    const url = `${baseUrl}/actresses/${id}`;

    const { articles, page } = await fetchArticles(url, {
        lazy: true,
        component: 'Actresses/Show',
        cookieRequired: true,
    });
    const actress = page.props.actress ?? {};
    const actressName = actress.name ?? `演员 ${id}`;

    const all = await collectArticles(articles, async (query) => {
        const result = await fetchArticles(url, {
            lazy: true,
            component: 'Actresses/Show',
            query,
            cookieRequired: true,
        });
        return result.articles;
    }, limit);

    return {
        title: `FC2CMADB - ${actressName} 作品`,
        link: url,
        description: `FC2CMADB 演员 ${actressName} 的最新作品`,
        item: toItems(all, limit),
    };
}
