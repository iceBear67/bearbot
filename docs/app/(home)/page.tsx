import Link from 'next/link';
import {
  ArrowRight,
  BookOpen,
  Boxes,
  KeyRound,
  MessageSquare,
  MonitorSmartphone,
  Rocket,
  ScrollText,
  ShieldCheck,
  Sparkles,
  Terminal,
  Workflow,
  Wrench,
} from 'lucide-react';

const sections = [
  {
    href: '/docs/getting-started/quick-start',
    icon: Rocket,
    title: '快速开始',
    description: '准备挂载目录与配置，用 Docker Compose 在几分钟内启动第一个 bearbot 容器。',
  },
  {
    href: '/docs/guides/chat-commands',
    icon: MessageSquare,
    title: '聊天与命令',
    description: '管理员令牌、频道绑定、/bb 命令、!bb 提问与 !steer 插入当前回合。',
  },
  {
    href: '/docs/guides/web-console',
    icon: MonitorSmartphone,
    title: 'Web 控制台',
    description: '运行总览、讨论串、Pi 主会话、子代理、凭据库、日志、故障恢复与诊断。',
  },
  {
    href: '/docs/guides/credential-vault',
    icon: ShieldCheck,
    title: '凭据库',
    description: '让 agent 只接触占位令牌，由独立代理进程按主机、路径与位置替换真实凭据。',
  },
];

const features = [
  {
    icon: Sparkles,
    title: '自我演进',
    description:
      '在聊天里提出需求，agent 编写扩展、技能与 MCP 配置，检查后应用并由快照支撑回滚。',
  },
  {
    icon: Wrench,
    title: '故障自修复',
    description: '启动失败或观察期退出时由独立 recovery 诊断修复，无法修复时进入维护状态等待管理员处理。',
  },
  {
    icon: KeyRound,
    title: '凭据保护',
    description: '真实凭据只出现在 root 所有的数据库与代理进程内存中，响应内容会被清洗回占位令牌。',
  },
  {
    icon: ScrollText,
    title: '可观测性',
    description: 'Web 控制台实时展示 Token 用量、阶段耗时、服务器资源、子代理进度与全部组件日志。',
  },
];

const docs = [
  {
    href: '/docs/getting-started',
    icon: BookOpen,
    title: '了解 bearbot',
    description: '架构、核心概念与运行方式。',
  },
  {
    href: '/docs/guides',
    icon: Terminal,
    title: '使用指南',
    description: '部署、配置、聊天命令、Web 控制台与凭据库。',
  },
  {
    href: '/docs/reference',
    icon: Boxes,
    title: '参考手册',
    description: '配置项、命令行、子代理定义与常见问题。',
  },
  {
    href: '/docs/operations/troubleshooting',
    icon: Workflow,
    title: '运维与排障',
    description: '备份迁移、权限修复与日志定位。',
  },
];

export default function HomePage() {
  return (
    <main className="flex flex-1 flex-col">
      <section className="relative overflow-hidden border-b border-fd-border/60">
        <div
          aria-hidden
          className="pointer-events-none absolute inset-0 bg-[radial-gradient(ellipse_at_top,_var(--color-fd-primary)_0%,transparent_55%)] opacity-[0.08]"
        />
        <div className="mx-auto flex max-w-5xl flex-col items-center px-6 py-20 text-center sm:py-28">
          <span className="mb-6 inline-flex items-center gap-2 rounded-full border border-fd-border bg-fd-card px-3 py-1 text-xs font-medium text-fd-muted-foreground">
            <img src="/logo.png" alt="" width={16} height={16} className="rounded-sm" />
            bearbot 用户文档
          </span>
          <h1 className="max-w-3xl text-4xl font-bold tracking-tight sm:text-5xl">
            在聊天中指挥一个能改造自己的 IM 机器人
          </h1>
          <p className="mt-5 max-w-2xl text-base leading-7 text-fd-muted-foreground sm:text-lg">
            bearbot 把 pi coding agent 接入 Telegram、QQ 与 Slack。管理员提出需求，agent
            编写扩展、技能与 MCP 配置来增强自己；改动经过检查后平滑生效，出错时由独立的
            recovery agent 诊断修复，或由管理员一键回滚。
          </p>
          <div className="mt-8 flex flex-wrap items-center justify-center gap-3">
            <Link
              href="/docs/getting-started/quick-start"
              className="inline-flex items-center gap-2 rounded-lg bg-fd-primary px-5 py-2.5 text-sm font-medium text-fd-primary-foreground transition-opacity hover:opacity-90"
            >
              快速开始
              <ArrowRight className="size-4" />
            </Link>
            <Link
              href="/docs"
              className="inline-flex items-center gap-2 rounded-lg border border-fd-border bg-fd-card px-5 py-2.5 text-sm font-medium transition-colors hover:bg-fd-accent"
            >
              浏览文档
            </Link>
          </div>
        </div>
      </section>

      <section className="mx-auto w-full max-w-5xl px-6 py-14">
        <div className="grid gap-4 sm:grid-cols-2">
          {sections.map((item) => (
            <Link
              key={item.href}
              href={item.href}
              className="group flex items-start gap-4 rounded-2xl border border-fd-border bg-fd-card p-5 transition-colors hover:bg-fd-accent/70"
            >
              <div className="flex size-10 shrink-0 items-center justify-center rounded-xl border bg-fd-muted text-fd-primary">
                <item.icon className="size-5" />
              </div>
              <div className="min-w-0">
                <h2 className="flex items-center gap-1.5 text-base font-semibold">
                  {item.title}
                  <ArrowRight className="size-4 -translate-x-1 opacity-0 transition-all group-hover:translate-x-0 group-hover:opacity-60" />
                </h2>
                <p className="mt-1.5 text-sm leading-6 text-fd-muted-foreground">
                  {item.description}
                </p>
              </div>
            </Link>
          ))}
        </div>
      </section>

      <section className="border-y border-fd-border/60 bg-fd-card/50">
        <div className="mx-auto w-full max-w-5xl px-6 py-14">
          <div className="grid gap-8 sm:grid-cols-2 lg:grid-cols-4">
            {features.map((feature) => (
              <div key={feature.title}>
                <feature.icon className="size-5 text-fd-primary" />
                <h3 className="mt-3 text-sm font-semibold">{feature.title}</h3>
                <p className="mt-1.5 text-sm leading-6 text-fd-muted-foreground">
                  {feature.description}
                </p>
              </div>
            ))}
          </div>
        </div>
      </section>

      <section className="mx-auto w-full max-w-5xl px-6 py-14">
        <h2 className="text-lg font-semibold">文档地图</h2>
        <div className="mt-5 grid gap-3 sm:grid-cols-2">
          {docs.map((item) => (
            <Link
              key={item.href}
              href={item.href}
              className="flex items-center gap-3.5 rounded-xl border border-fd-border bg-fd-background p-4 transition-colors hover:bg-fd-accent/60"
            >
              <item.icon className="size-5 shrink-0 text-fd-muted-foreground" />
              <div className="min-w-0">
                <div className="text-sm font-medium">{item.title}</div>
                <div className="mt-0.5 truncate text-xs text-fd-muted-foreground">
                  {item.description}
                </div>
              </div>
            </Link>
          ))}
        </div>
      </section>

      <footer className="mt-auto border-t border-fd-border/60">
        <div className="mx-auto flex w-full max-w-5xl flex-col items-center justify-between gap-2 px-6 py-6 text-xs text-fd-muted-foreground sm:flex-row">
          <span>bearbot 文档 · 基于 Fumadocs 构建</span>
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
