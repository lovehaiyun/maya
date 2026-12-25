# 玛雅社区 · Maya Community

![页面预览](preview.png)

抓取 [Maya・Board](http://www.mexhuge.com/) 四个版块 —— **图霸天下 / 网友自拍 / 亚洲电影 / 作品转载** ——
的最新帖子,由 **GitHub Actions 每天北京时间 02:00** 自动更新,
生成一页深色鎏金杂志风格的「玛雅社区」每日精选。

- 点击卡片 **页内弹层阅读**(正文摘录 + 最多 24 张配图),不跳转原网页。
- **分类页**:`tuba.html / zipai.html / dianying.html / zhuanzai.html`(主页版块标题旁的"分类页 ↗");
  分类页内导航可互跳 / 回主页,展示该版块全部帖子。
- **手机九宫格**:≤700px 为 3 列纯图块网格(首屏 3×3),点块开弹层读详情。
- **跨天累积**:首次运行每版块抓列表 1~7 页作种子(约 175 条);之后每天只抓第 1 页,
  按帖子 ID 去重合并、旧帖内容复用;每版块上限 `THREADS_MAX`(默认 600)。
  页面首屏展开 12 条,其余点「加载更多」逐批展开。
- 无图帖子自动降级为鎏金文字卡;单帖抓取失败不影响整页生成。

## 工作流

```
.github/workflows/daily.yml   cron: 0 18 * * *  (UTC)  =  北京时间 02:00
        │
        ▼
scripts/scrape.mjs            抓取 4 个版块列表页 + 每帖正文/配图
        │                     (零依赖,纯 Node 20 fetch;Discuz 5.5 的 GBK 页面)
        ▼
site/index.html + 4 个分类页      页面结构(瘦身版,数据不内联)
site/data.js  site/data-<slug>.js 弹层数据(defer 异步加载)
site/data.json                    结构化数据(回读合并用)
scripts/template.html     页面设计模板(占位符注入 + 弹层脚本)
```

## 本地运行

```bash
node scripts/scrape.mjs
# 可选环境变量:
#   FORUM_USER / FORUM_PASS   登录以抓取私密版块
#   THREADS_PER_BOARD=12      首屏展开条数
#   THREADS_MAX=600           每版块累积上限
```

本地账号也可放在项目根目录 `config.local.json`(已 gitignore,不会随仓库推送):

```json
{ "forumUser": "你的账号", "forumPass": "你的密码" }
```

产物在 `site/index.html`,直接用浏览器打开即可预览。

## GitHub 配置

仓库 **Settings → Secrets and variables → Actions** 中添加:

| Secret       | 说明                     |
| ------------ | ------------------------ |
| `FORUM_USER` | 论坛账号(如已注册)     |
| `FORUM_PASS` | 论坛密码                 |

> 『图霸天下』『亚洲电影』为私密版块,游客只能看到登录页;配置后每日自动登录抓取。
> 不配置也能跑,只是这两个版块显示占位提示。

启用 **GitHub Pages**(Settings → Pages → Source 选 *GitHub Actions*)后,
每次运行会把 `site/` 发布到 <https://lovehaiyun.github.io/maya/>;
分支源模式下则服务根目录的 `index.html`(workflow 自动复制)。

## 说明

- cron 为 UTC;北京时间 02:00 即 `0 18 * * *`。GitHub 的定时任务在高峰期可能延迟数分钟,属正常现象。
- 也可在 Actions 页手动触发(`workflow_dispatch`)随时更新。
- 站点名称在 `scripts/template.html` 与 `scripts/scrape.mjs`(render 函数)中,改一处标题即可全局换名。