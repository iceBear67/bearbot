import Link from 'next/link';
import {
  ArrowRight,
  BookOpen,
  Boxes,
  GitBranch,
  KeyRound,
  Layers,
  MessageSquare,
  MonitorSmartphone,
  Rocket,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  Terminal,
  Workflow,
  Wrench,
} from 'lucide-react';
import { BuildInfo } from '@/components/build-info';
import { HomeScenario } from '@/components/home-scenario';
import { withBasePath } from '@/lib/base-path';

const platforms = ['Telegram', 'QQ', 'Slack', '本地终端控制台'];

const quickStartSteps = [
  {
    step: '01',
    title: '准备配置与目录',
    detail: '配置模型服务与聊天平台凭据，挂载工作区、快照与配置目录。',
    code: 'bearbot.toml',
  },
  {
    step: '02',
    title: '启动单个容器',
    detail: '一个容器内运行完整守护进程、网关、agent 与可选的凭据代理和 Web 控制台。',
    code: 'docker compose up -d',
  },
  {
    step: '03',
    title: '领取管理员并开始对话',
    detail: '在群聊中用一次性令牌绑定管理员身份，随后直接用自然语言扩展功能。',
    code: '/bb bind',
  },
];

const docLinks = [
  {
    href: '/docs/getting-started/quick-start',
    icon: Rocket,
    title: '快速开始',
    description: '准备目录与配置，几分钟内跑起第一个 bearbot 容器。',
  },
  {
    href: '/docs/guides/chat-commands',
    icon: MessageSquare,
    title: '聊天与命令',
    description: '管理员令牌、频道绑定、/bb 命令、!bb 提问与 !steer 插话。',
  },
  {
    href: '/docs/guides/web-console',
    icon: MonitorSmartphone,
    title: 'Web 控制台',
    description: '运行总览、讨论串、主会话、子代理、凭据库、日志与快照诊断。',
  },
  {
    href: '/docs/guides/credential-vault',
    icon: ShieldCheck,
    title: '凭据库',
    description: '用占位令牌隔离真实密钥，按主机、路径与请求位置透明替换。',
  },
  {
    href: '/docs/reference',
    icon: Boxes,
    title: '参考手册',
    description: 'bearbot.toml 配置项、bearbotd 命令行、目录结构与子代理定义。',
  },
  {
    href: '/docs/operations/troubleshooting',
    icon: Workflow,
    title: '运维与排障',
    description: '挂载目录迁移、权限检查、故障定位与日志查看。',
  },
];

export default function HomePage() {
  return (
    <main className="flex flex-1 flex-col">
      {/* Hero 与交互式群聊演进演示 */}
      <section className="relative overflow-hidden border-b border-fd-border/60">
        <div
          aria-hidden
          className="pointer-events-none absolute inset-0 bg-[radial-gradient(ellipse_80%_50%_at_50%_-10%,var(--color-fd-primary),transparent_65%)] opacity-[0.09]"
        />
        <div
          aria-hidden
          className="pointer-events-none absolute inset-0 bg-[radial-gradient(var(--color-fd-border)_1px,transparent_1px)] [background-size:24px_24px] opacity-35 [mask-image:radial-gradient(ellipse_70%_55%_at_50%_20%,#000_35%,transparent_100%)]"
        />

        <div className="relative mx-auto grid max-w-7xl items-center gap-12 px-6 py-14 sm:py-18 lg:grid-cols-[minmax(0,0.86fr)_minmax(0,1.14fr)] lg:gap-14 lg:py-20">
          {/* 左侧：项目介绍与行动按钮 */}
          <div className="flex flex-col items-start text-left">
            <div className="mb-6 inline-flex flex-wrap items-center gap-2 rounded-full border border-fd-border bg-fd-card/90 px-3.5 py-1.5 text-xs font-medium text-fd-muted-foreground shadow-2xs backdrop-blur-xs">
              <img
                src={withBasePath('/logo.png')}
                alt=""
                width={18}
                height={18}
                className="size-4.5 rounded-sm bg-white p-0.5"
              />
              <span className="font-semibold text-fd-foreground">bearbot</span>
              <span className="text-fd-border">·</span>
              <span>{platforms.join(' / ')}</span>
            </div>

            <h1 className="text-4xl font-bold tracking-tight text-fd-foreground sm:text-5xl lg:leading-[1.14]">
              让 Bot 适应你。
            </h1>

            <p className="mt-5 text-base leading-7 text-fd-muted-foreground sm:text-lg sm:leading-8">
              bearbot 将 pi 接入日常对话。你提出想法，它就地为自己编写扩展、技能与
              MCP 配置，通过校验并保存快照后平滑重启生效；还可将真实密钥交由独立凭据代理保管，
              出现故障时由恢复进程自动修复。
            </p>

            <div className="mt-8 flex flex-wrap items-center gap-3">
              <Link
                href="/docs/getting-started/quick-start"
                className="inline-flex items-center gap-2 rounded-xl bg-fd-primary px-5 py-2.5 text-sm font-medium text-fd-primary-foreground shadow-xs transition-opacity hover:opacity-90"
              >
                快速开始
                <ArrowRight className="size-4" />
              </Link>
              <Link
                href="/docs"
                className="inline-flex items-center gap-2 rounded-xl border border-fd-border bg-fd-card px-5 py-2.5 text-sm font-medium text-fd-foreground transition-colors hover:bg-fd-accent"
              >
                <BookOpen className="size-4 text-fd-muted-foreground" />
                浏览文档
              </Link>
            </div>
          </div>

          {/* 右侧：交互式群聊演进演示与同步旁注 */}
          <div className="min-w-0">
            <HomeScenario />
          </div>
        </div>
      </section>

      {/* 核心机制 Bento 网格 */}
      <section className="mx-auto w-full max-w-6xl px-6 py-20">
        <div className="max-w-2xl">
          <span className="text-xs font-semibold tracking-wider text-fd-primary uppercase">
            核心能力
          </span>
          <h2 className="mt-2 text-2xl font-bold tracking-tight sm:text-3xl">
            把编码能力、凭据安全与运维兜底装进同一个容器
          </h2>
          <p className="mt-3 text-sm leading-6 text-fd-muted-foreground sm:text-base">
            每次功能扩展都有完整的检查、快照、重启确认与回滚链路，让机器人可以长期安全地留在真实工作群里。
          </p>
        </div>

        <div className="mt-10 grid gap-4 md:grid-cols-3">
          {/* 宽卡 1：自我演进 */}
          <Link
            href="/docs/guides/self-evolution"
            className="group relative flex flex-col justify-between overflow-hidden rounded-3xl border border-fd-border bg-fd-card p-6 transition-colors hover:bg-fd-accent/45 md:col-span-2"
          >
            <div>
              <div className="flex items-center justify-between">
                <span className="flex size-10 items-center justify-center rounded-2xl border border-fd-border bg-fd-background text-fd-primary">
                  <Sparkles className="size-5" />
                </span>
                <ArrowRight className="size-4 text-fd-muted-foreground transition-transform group-hover:translate-x-0.5" />
              </div>
              <h3 className="mt-5 text-lg font-semibold">根据你的需要而进化</h3>
              <p className="mt-2 max-w-xl text-sm leading-6 text-fd-muted-foreground">
                无需笨重的 Hermes Agent 来覆盖你的使用场景。只需在聊天里描述需求，agent 即可直接根据你的需要编写扩展、技能、定时任务与 MCP 配置。原会话上下文无缝衔接。让 Agent 适应你，而不是你适应 Agent.
              </p>
            </div>

            <div className="mt-6 flex flex-wrap items-center gap-2 text-xs">
              {['编写扩展', '类型与试运行检查', 'Git 快照', '平滑重启', '主动确认'].map(
                (label, idx, arr) => (
                  <div key={label} className="inline-flex items-center gap-2">
                    <span className="rounded-lg border border-fd-border bg-fd-background px-2.5 py-1 font-medium text-fd-foreground">
                      {label}
                    </span>
                    {idx < arr.length - 1 && (
                      <ArrowRight className="size-3.5 text-fd-muted-foreground" />
                    )}
                  </div>
                ),
              )}
            </div>
          </Link>

          {/* 卡片 2：凭据库 */}
          <Link
            href="/docs/guides/credential-vault"
            className="group flex flex-col justify-between rounded-3xl border border-fd-border bg-fd-card p-6 transition-colors hover:bg-fd-accent/45"
          >
            <div>
              <div className="flex items-center justify-between">
                <span className="flex size-10 items-center justify-center rounded-2xl border border-fd-border bg-fd-background text-amber-600 dark:text-amber-400">
                  <KeyRound className="size-5" />
                </span>
                <ArrowRight className="size-4 text-fd-muted-foreground transition-transform group-hover:translate-x-0.5" />
              </div>
              <h3 className="mt-5 text-lg font-semibold">凭据库隔离真实密钥</h3>
              <p className="mt-2 text-sm leading-6 text-fd-muted-foreground">
                agent 的代码、环境变量与日志里只存在 <code className="rounded bg-amber-500/15 px-1.5 py-0.5 font-mono text-xs text-amber-700 dark:text-amber-300">bbv1_...</code>{' '}
                占位令牌。高性能密钥库代理按域名、路径与请求位置替换真实凭据，并在响应返回前清洗泄漏的密钥。还可配置上行 HTTP 代理或直接关闭此功能。
              </p>
            </div>
            <div className="mt-6 rounded-xl border border-fd-border/80 bg-fd-background px-3 py-2 font-mono text-[11px] text-fd-muted-foreground">
              agent → <span className="text-amber-600 dark:text-amber-400">bbv1_...</span> → vault → sk-.....
            </div>
          </Link>

          {/* 卡片 3：故障自修复与回滚 */}
          <Link
            href="/docs/guides/recovery"
            className="group flex flex-col justify-between rounded-3xl border border-fd-border bg-fd-card p-6 transition-colors hover:bg-fd-accent/45"
          >
            <div>
              <div className="flex items-center justify-between">
                <span className="flex size-10 items-center justify-center rounded-2xl border border-fd-border bg-fd-background text-emerald-600 dark:text-emerald-400">
                  <Wrench className="size-5" />
                </span>
                <ArrowRight className="size-4 text-fd-muted-foreground transition-transform group-hover:translate-x-0.5" />
              </div>
              <h3 className="mt-5 text-lg font-semibold">故障自修复与一键回滚</h3>
              <p className="mt-2 text-sm leading-6 text-fd-muted-foreground">
                启动失败或观察期内异常退出时，独立的 recovery 进程自动诊断并修复工作区。管理员随时可通过{' '}
                <code className="rounded bg-fd-muted px-1.5 py-0.5 font-mono text-xs">/bb rollback</code>{' '}
                直接回退到任意快照，即便 agent 已经卡死也能执行。
              </p>
            </div>
            <div className="mt-6 flex items-center gap-2 text-xs text-fd-muted-foreground">
              <GitBranch className="size-3.5 text-emerald-600 dark:text-emerald-400" />
              <span>apply/12</span>
              <span>·</span>
              <RotateCcw className="size-3.5" />
              <span>last-good</span>
            </div>
          </Link>

          {/* 宽卡 4：多平台与子代理 */}
          <Link
            href="/docs/guides/subagents"
            className="group flex flex-col justify-between rounded-3xl border border-fd-border bg-fd-card p-6 transition-colors hover:bg-fd-accent/45 md:col-span-2"
          >
            <div>
              <div className="flex items-center justify-between">
                <span className="flex size-10 items-center justify-center rounded-2xl border border-fd-border bg-fd-background text-sky-600 dark:text-sky-400">
                  <Layers className="size-5" />
                </span>
                <ArrowRight className="size-4 text-fd-muted-foreground transition-transform group-hover:translate-x-0.5" />
              </div>
              <h3 className="mt-5 text-lg font-semibold">多平台统一接入与子代理协作</h3>
              <p className="mt-2 max-w-xl text-sm leading-6 text-fd-muted-foreground">
                支持同时连接 Telegram、QQ、Slack 并可通过 chat-sdk 轻易添加更多平台支持。面对耗时研发或巡检任务，可将工作派发给子代理并行处理，并在完成后自动回报。对于高负载任务，bearbot 同时支持调用远程 ACP 服务器调整卸载到其他服务器。
              </p>
            </div>
            <div className="mt-6 flex flex-wrap gap-2 text-xs text-fd-muted-foreground">
              {['Telegram', 'QQ', 'Slack', 'pi 子代理', 'ACP 外部子代理'].map(
                (item) => (
                  <span
                    key={item}
                    className="rounded-full border border-fd-border bg-fd-background px-3 py-1 font-medium text-fd-foreground/85"
                  >
                    {item}
                  </span>
                ),
              )}
            </div>
          </Link>
        </div>
      </section>

      {/* Web 控制台实景展示 */}
      <section className="border-y border-fd-border/60 bg-fd-card/45">
        <div className="mx-auto w-full max-w-6xl px-6 py-20">
          <div className="flex flex-col justify-between gap-6 md:flex-row md:items-end">
            <div className="max-w-2xl">
              <span className="text-xs font-semibold tracking-wider text-fd-primary uppercase">
                Web 控制台
              </span>
              <h2 className="mt-2 text-2xl font-bold tracking-tight sm:text-3xl">
                用量、对话、凭据与故障状态一目了然
              </h2>
              <p className="mt-3 text-sm leading-6 text-fd-muted-foreground sm:text-base">
                启用内置的控制台，通过 Passkey 或命令行一次性令牌登录，实时查看 Token 与费用趋势、讨论串、
                主会话、子代理进度、凭据规则、组件日志与 Git 快照。
              </p>
            </div>
            <Link
              href="/docs/guides/web-console"
              className="inline-flex shrink-0 items-center gap-2 self-start rounded-xl border border-fd-border bg-fd-background px-4 py-2 text-sm font-medium transition-colors hover:bg-fd-accent md:self-auto"
            >
              了解 Web 控制台
              <ArrowRight className="size-4" />
            </Link>
          </div>

          <div className="mt-10 flex flex-col items-start gap-6 lg:flex-row lg:items-center">
            <div className="min-w-0 flex-1 overflow-hidden rounded-3xl border border-fd-border bg-fd-background shadow-[0_24px_70px_-32px_rgba(15,23,42,0.22)] dark:shadow-[0_28px_80px_-28px_rgba(0,0,0,0.72)]">
              <img
                src={withBasePath('/screenshots/03-overview-desktop-light-today.png')}
                alt="bearbot Web 控制台运行总览页面（浅色主题）"
                className="block w-full dark:hidden"
              />
              <img
                src={withBasePath('/screenshots/04-overview-desktop-dark-today.png')}
                alt="bearbot Web 控制台运行总览页面（深色主题）"
                className="hidden w-full dark:block"
              />
            </div>
            <div className="w-56 shrink-0 overflow-hidden rounded-3xl border border-fd-border bg-fd-background shadow-[0_18px_50px_-24px_rgba(15,23,42,0.24)] sm:w-64 dark:shadow-[0_22px_60px_-22px_rgba(0,0,0,0.72)]">
              <img
                src={withBasePath('/screenshots/08-overview-mobile-light.png')}
                alt="bearbot Web 控制台手机端运行总览页面（浅色主题）"
                className="block w-full dark:hidden"
              />
              <img
                src={withBasePath('/screenshots/10-overview-mobile-dark.png')}
                alt="bearbot Web 控制台手机端运行总览页面（深色主题）"
                className="hidden w-full dark:block"
              />
            </div>
          </div>
        </div>
      </section>

      {/* 快速上手与文档地图 */}
      <section className="mx-auto w-full max-w-6xl px-6 py-20">
        <div className="grid gap-12 lg:grid-cols-[1fr_1.35fr]">
          {/* 左侧：三步部署 */}
          <div>
            <span className="text-xs font-semibold tracking-wider text-fd-primary uppercase">
              上手流程
            </span>
            <h2 className="mt-2 text-2xl font-bold tracking-tight">三步启动你的 bearbot</h2>
            <p className="mt-2.5 text-sm leading-6 text-fd-muted-foreground">
              单容器运行，目录挂载清晰，升级与迁移都很方便。
            </p>

            <ol className="mt-7 space-y-4">
              {quickStartSteps.map((item) => (
                <li
                  key={item.step}
                  className="rounded-2xl border border-fd-border bg-fd-card p-4"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2.5">
                      <span className="font-mono text-xs font-semibold text-fd-primary">
                        {item.step}
                      </span>
                      <h3 className="text-sm font-semibold">{item.title}</h3>
                    </div>
                    <code className="rounded-md bg-fd-muted px-2 py-0.5 font-mono text-[11px] text-fd-muted-foreground">
                      {item.code}
                    </code>
                  </div>
                  <p className="mt-1.5 text-xs leading-5 text-fd-muted-foreground">
                    {item.detail}
                  </p>
                </li>
              ))}
            </ol>

            <Link
              href="/docs/getting-started/quick-start"
              className="mt-5 inline-flex items-center gap-1.5 text-sm font-medium text-fd-primary hover:underline"
            >
              查看完整部署指南
              <ArrowRight className="size-4" />
            </Link>
          </div>

          {/* 右侧：文档入口 */}
          <div>
            <span className="text-xs font-semibold tracking-wider text-fd-primary uppercase">
              文档导航
            </span>
            <h2 className="mt-2 text-2xl font-bold tracking-tight">按主题查阅文档</h2>
            <p className="mt-2.5 text-sm leading-6 text-fd-muted-foreground">
              从首次部署到凭据代理、子代理定义与日常排障，都可以直接检索。
            </p>

            <div className="mt-7 grid gap-3 sm:grid-cols-2">
              {docLinks.map((item) => (
                <Link
                  key={item.href}
                  href={item.href}
                  className="group flex items-start gap-3.5 rounded-2xl border border-fd-border bg-fd-card p-4 transition-colors hover:bg-fd-accent/55"
                >
                  <span className="flex size-9 shrink-0 items-center justify-center rounded-xl border border-fd-border bg-fd-background text-fd-primary">
                    <item.icon className="size-4" />
                  </span>
                  <div className="min-w-0">
                    <div className="flex items-center gap-1 text-sm font-semibold">
                      {item.title}
                      <ArrowRight className="size-3.5 -translate-x-0.5 opacity-0 transition-all group-hover:translate-x-0 group-hover:opacity-70" />
                    </div>
                    <p className="mt-1 text-xs leading-5 text-fd-muted-foreground">
                      {item.description}
                    </p>
                  </div>
                </Link>
              ))}
            </div>
          </div>
        </div>
      </section>

      {/* 页脚 */}
      <footer className="mt-auto border-t border-fd-border/60">
        <div className="mx-auto flex w-full max-w-6xl flex-col items-center justify-between gap-3 px-6 py-6 text-xs text-fd-muted-foreground sm:flex-row">
          <div className="flex flex-col items-center gap-1 sm:items-start">
            <span className="inline-flex items-center gap-2">
              <Terminal className="size-3.5" />
              bearbot 文档 · 基于 Fumadocs 构建。 Inspired by KunBot Project from @Kunologist
            </span>
            <BuildInfo />
          </div>
          <div className="flex items-center gap-4">
            <a
              href="https://github.com/iceBear67/bearbot"
              className="hover:text-fd-foreground"
              target="_blank"
              rel="noreferrer"
            >
              GitHub
            </a>
            <Link href="/llms.txt" className="hover:text-fd-foreground">
              llms.txt
            </Link>
          </div>
        </div>
      </footer>
    </main>
  );
}
