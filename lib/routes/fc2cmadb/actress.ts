import type { Context } from 'hono';

import type { Data, Route } from '@/types';

import { baseUrl, collectArticles, ctxLimit, diagnose, excludeKeywords, fetchArticles, requireCookie, toItems } from './utils';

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
源站演员页对未登录访客一律返回 403，因此**必须**配置登录后的令牌：
1. 用**无痕窗口**登录 fc2cmadb.com，**勾选「记住我」**（不勾就不会签发 \`remember_web\`，普通窗口里看到的往往是几天前留下的旧值，早已作废）；
2. 开发者工具 → Network → 找登录那个请求（\`/login\`）→ Response Headers → 复制 \`Set-Cookie\` 里 \`remember_web_...\` 的值；这是服务器刚签发、还没被用过的令牌，比从 Application 面板里抄更可靠；
3. 复制后关掉窗口即可。实测源站用这枚令牌恢复登录时**不会换发新的**，同一枚可以长期复用；但**只要你在任何地方重新登录一次，旧的立刻作废**，所以别在别的设备再登一遍；
4. 配置环境变量 \`FC2CMADB_COOKIE\` 为**这段 Value 令牌本身**即可——\`ageVerified=true\` 与键名由路由自动补齐，无需填写完整 Cookie。填完整 Cookie 也能识别。

排查用：在演员路由后加 \`?debug=1\`，会直接返回种子是否被源站接受、缓存里有没有旧罐、Upstash 是否连通，不必靠猜。再加 \`&seed=<令牌>\` 可以直接试跑一枚候选令牌（令牌里的 \`+\` 要写成 \`%2B\`），**免去改环境变量和重新部署**；只要判定有效，换发后的 Cookie 会立刻写进 Redis，普通路由当场可用。

**强烈建议同时接一个免费 Upstash Redis**：源站的 session 只活 2 小时，且 \`remember_web\` 令牌每用一次就会被服务器换掉、旧的立即作废。浏览器能一直登录，是因为它会把服务器下发的新 Cookie 存下来；而静态环境变量做不到这一点，所以只配 \`FC2CMADB_COOKIE\` 时通常只能成功一两次就失效。在 Vercel 的 Storage（Marketplace）里一键装 Upstash Redis 并连到本项目，路由会自动识别 \`KV_REST_API_URL\` / \`KV_REST_API_TOKEN\`（或 Upstash 直连的 \`UPSTASH_REDIS_REST_URL\` / \`UPSTASH_REDIS_REST_TOKEN\`），把换发的新 Cookie 存进去实现自动续期，环境变量只需作为一个「曾经有效过」的种子。**不需要设置 \`CACHE_TYPE=redis\`**——那会把所有路由的缓存都写进 Redis，白烧免费额度。

每条 item 会抓取影片详情页，包含 ID、販売者、女優、モザイク、販売日、収録時間、タグ 等日文原始字段。可用通用参数 \`?limit=\` 调整条数。
\n**屏蔽关键词**：在地址后加 \`?exclude=关键词1|关键词2\`，标题、販売者、タグ、女優 任一字段命中即剔除该作品（大小写不敏感，支持逗号分隔）。想长期生效就配环境变量 \`FC2CMADB_EXCLUDE\`（用 \`|\` 或逗号分隔），三条路由共用同一份名单；查询参数会在它基础上临时追加。剔除后条数不足时会自动多翻一页补齐（最多 8 页），也可以直接加大 \`?limit=\`。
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
                description: '登录 fc2cmadb.com 后 Application > Cookies 中 remember_web_... 那一项的 Value 令牌本身（无需 ageVerified 与键名，路由自动补齐；填完整 Cookie 也可）。源站演员页对未登录访客返回 403。',
            },
        ],
    },
};

async function handler(ctx: Context): Promise<Data> {
    const id = ctx.req.param('id') ?? '';
    const url = `${baseUrl}/actresses/${id}`;

    if (ctx.req.query('debug') === '1') {
        const report = await diagnose(`actresses/${id}`, ctx.req.query('seed'));
        const text = JSON.stringify(report, null, 2);
        // RSSHub 的空 item 会被拦成 "this route is empty"，所以包成一条占位 entry
        return {
            title: 'fc2cmadb 诊断结果',
            link: url,
            description: `\`\`\`json\n${text}\n\`\`\``,
            item: [
                {
                    title: `诊断：${report.verdict ?? 'unknown'}`,
                    link: url,
                    description: `<pre>${text}</pre>`,
                    pubDate: new Date().toISOString(),
                },
            ],
        };
    }

    await requireCookie();
    const limit = ctxLimit(ctx, defaultLimit);
    const exclude = excludeKeywords(ctx);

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
    }, limit, exclude);

    return {
        title: `FC2CMADB - ${actressName} 作品`,
        link: url,
        description: `FC2CMADB 演员 ${actressName} 的最新作品`,
        item: await toItems(all, limit, exclude),
    };
}
