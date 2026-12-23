# bearbot 文档

面向用户的文档站点，使用 [Fumadocs](https://fumadocs.dev/)（Next.js + Fumadocs MDX）构建。正文位于 `content/docs/`，目录结构由各目录下的 `meta.json` 定义。

## 本地运行

```sh
cd docs
npm ci
npm run dev
```

打开 http://localhost:3000 。生产构建：

```sh
npm run build
npm run start
```

类型检查：

```sh
npm run types:check
```

## 内容组织

| 目录 | 内容 |
|---|---|
| `content/docs/getting-started/` | 了解 bearbot、准备环境与启动容器、配置模型、管理员设置 |
| `content/docs/guides/` | 平台接入、聊天命令、控制台、自我演进、故障恢复、Web 控制台、子代理、凭据库 |
| `content/docs/reference/` | 配置、命令行、文件布局、子代理定义字段、常见问题 |
| `content/docs/operations/` | 挂载目录迁移与故障排查 |

页面使用 MDX，frontmatter 支持 `title`、`description`、`icon`（Lucide 图标名，由 `lib/source.ts` 的 `lucideIconsPlugin` 解析）。自定义组件定义在 `components/mdx.tsx`：

- `Screenshot`：带说明文字和点击放大功能的截图（图片放在 `public/screenshots/`，可用 `docs/public/` 下的文件）；
- `Lightbox`：多张图片共用缩放查看器；
- `Steps` / `Step`、`Tabs` / `Tab`、`Accordion` / `Accordions` 来自 Fumadocs UI。

样式与主题在 `app/global.css`；界面文案的中文翻译在 `lib/i18n.ts`。

## 静态导出与 GitHub Pages

推送 `v*` 标签时，CI 在全部测试和镜像检查通过后构建文档静态站点，并推送到 `gh-pages` 分支：

```sh
cd docs
DOCS_EXPORT=1 \
DOCS_BASE_PATH=/bearbot \
DOCS_SITE_URL=https://icebear67.github.io/bearbot \
DOCS_COMMIT=$(git rev-parse HEAD) \
DOCS_TAG=v1.2.3 \
npm run build
```

导出结果位于 `docs/out`。`DOCS_COMMIT` 与 `DOCS_TAG` 显示在文档页与首页的页脚；`DOCS_BASE_PATH` 需要与 GitHub Pages 仓库路径一致。本地预览静态导出结果时，把 `docs/out` 放到该路径下，例如 `/tmp/site/bearbot`。

## 其他入口

- `/llms.txt` 与 `/llms-full.txt`：供 AI 工具读取的文档索引与全文；
- `/llms.mdx/docs/<路径>.md`：单页 Markdown（开发模式下 `/docs/<路径>.md` 会重写到这个地址）；
- `/og/docs/...`：页面 Open Graph 图片；
- `/api/search`：导出的站内搜索索引，浏览器端静态搜索从该地址读取。
