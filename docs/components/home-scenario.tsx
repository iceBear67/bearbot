'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { BookOpen, CheckCircle2, GitCommitHorizontal, Server } from 'lucide-react';
import {
  BotBubble,
  CheckBadge,
  ScenarioAnnotation,
  ScenarioWindow,
  SystemDivider,
  ThinkingIndicator,
  UserBubble,
  UserTypingSkeleton,
  VaultTokenHint,
  VaultTokenPill,
  computeStepTimings,
  type ScenarioDefinition,
} from '@/components/scenario-chat';

const giteaScenario: ScenarioDefinition = {
  id: 'gitea-webhook',
  channelTitle: '# 研发群 · bearbot',
  steps: [
    {
      tag: '01 · 提出需求',
      title: '在群聊里直接交代新功能',
      caption: '管理员在日常群聊中提出需求，bearbot 识别身份后直接进入扩展编写流程。',
      durationMs: 1300,
    },
    {
      tag: '02 · 编写与检查',
      title: '自动编写扩展并运行试运行校验',
      caption: 'agent 在工作区编写 Gitea webhook 扩展并执行类型与试运行检查，试运行不占用真实端口。',
      durationMs: 800,
    },
    {
      tag: '03 · 登记应用',
      title: '检查通过，安排在回合结束后生效',
      caption: '扩展通过全部检查后返回 webhook 地址并登记应用，等本轮回复结束再平滑重启。',
      durationMs: 1200,
    },
    {
      tag: '04 · 快照与重启',
      title: '打好 Git 快照，平滑重启并确认生效',
      caption: '守护进程先创建 Git 快照 apply/12，再重启 agent 进程并沿用原会话，启动后主动确认。',
      durationMs: 1000,
    },
    {
      tag: '05 · 实时响应',
      title: '新扩展开始接收外部事件',
      caption: '热加载后的 webhook 扩展已经开始工作，收到 Gitea 推送后实时把提交记录发回群聊。',
      durationMs: 2100,
    },
    {
      tag: '06 · 凭据隔离',
      title: '用 bbv1_ 占位令牌安全接入外部服务',
      caption: '成员传入凭据库签发的 bbv1_ 占位令牌，真实密钥仅由 bearbot-vault 在出站请求时替换。',
      durationMs: 1800,
    },
    {
      tag: '07 · 二次校验',
      title: '复用已有能力，编写定时汇总并校验',
      caption: 'bearbot 复用 commit 数据编写每日汇总推送扩展，并执行类型校验与试运行检查。',
      durationMs: 800,
    },
    {
      tag: '08 · 检查通过',
      title: '绑定占位令牌，登记在回合结束后应用',
      caption: '新扩展检查全部通过，配置中只保存 bbv1_ 占位令牌，等待本轮对话结束后重启生效。',
      durationMs: 1100,
    },
    {
      tag: '09 · 生效与兜底',
      title: '新任务上线，随时可回滚或自动修复',
      caption: '保存快照 apply/13 并完成重启；异常时由 recovery 自动修复，也可随时执行 /bb rollback。',
      durationMs: 950,
    },
  ],
  renderMessages(step, stepElapsedMs) {
    return (
      <>
        <div className="text-center text-[11px] text-fd-muted-foreground">今天 14:00</div>

        <UserBubble sender="iceBear67 · 管理员" animate={false}>
          bb, 写个 webhook 接受来自 gitea 的 commit 消息
        </UserBubble>

        {step === 1 && <ThinkingIndicator text="正在编写 extensions/gitea-webhook 并执行 check" />}

        {step >= 2 && (
          <BotBubble
            extra={
              <div className="animate-chat-msg-delay w-full max-w-md rounded-2xl border border-fd-border bg-fd-card p-3.5 shadow-2xs">
                <div className="flex items-center justify-between gap-2 text-[11px] text-fd-muted-foreground">
                  <span className="font-medium text-fd-foreground">Gitea Webhook 监听地址</span>
                  <CheckBadge />
                </div>
                <code className="mt-2 block overflow-x-auto rounded-lg bg-fd-muted px-2.5 py-1.5 font-mono text-xs text-fd-foreground">
                  POST https://bot.example.com/hooks/gitea
                </code>
                <div className="mt-2 text-[11px] text-fd-muted-foreground">
                  将在本轮结束后创建快照并平滑应用
                </div>
              </div>
            }
          >
            好的，我已经写好了 Gitea webhook 扩展并通过检查，本轮对话结束后会自动重启生效。
          </BotBubble>
        )}

        {step >= 3 && (
          <>
            <SystemDivider text="已保存快照 apply/12 · 进程平滑重启完成" />
            <BotBubble delayed>
              webhook 已生效！现在可以接收来自 Gitea 的 commit 推送了。
            </BotBubble>
          </>
        )}

        {step >= 4 && (
          <>
            <div className="animate-chat-divider text-center text-[11px] text-fd-muted-foreground">
              今天 14:02
            </div>
            <div className="animate-chat-msg flex flex-col items-start gap-1">
              <span className="pl-1 text-[11px] text-fd-muted-foreground">
                bearbot · gitea-webhook
              </span>
              <div className="w-full max-w-lg rounded-2xl rounded-bl-md border border-fd-border bg-fd-card p-3.5 shadow-2xs">
                <div className="flex items-center gap-1.5 text-xs font-medium text-fd-primary">
                  <GitCommitHorizontal className="size-4 shrink-0" />
                  <span className="font-mono">[org/project:main]</span>
                </div>
                <p className="mt-1.5 font-mono text-xs leading-6 text-fd-foreground">
                  (21bb434) iceBear67: 视频接口文档补充编辑与延长视频，示例模型不再随上架顺序变化
                </p>
              </div>
            </div>
          </>
        )}

        {step === 4 && stepElapsedMs >= 1000 && (
          <UserTypingSkeleton sender="lin · 群成员" lines={2} />
        )}

        {step >= 5 && (
          <UserBubble sender="lin · 群成员" tone="secondary" hint={<VaultTokenHint />}>
            bb, 每天把你收到的所有 commit diff 内容总结生成报告发到企业微信群，secret 是{' '}
            <VaultTokenPill token="bbv1_wecom_9f4c8e2a" />
          </UserBubble>
        )}

        {step === 6 && <ThinkingIndicator text="正在编写每日 commit diff 汇总扩展并执行 check" />}

        {step >= 7 && (
          <BotBubble
            extra={
              <div className="animate-chat-msg-delay inline-flex flex-wrap items-center gap-2 rounded-xl border border-fd-border bg-fd-card px-3 py-1.5 text-[11px] text-fd-muted-foreground">
                <CheckBadge />
                <span>·</span>
                <span>已绑定占位令牌</span>
                <code className="rounded bg-amber-500/15 px-1.5 py-0.5 font-mono text-amber-700 dark:text-amber-300">
                  bbv1_wecom_9f4c8e2a
                </code>
              </div>
            }
          >
            好的，我已经写好每日 commit diff 总结与企业微信推送任务，检查全部通过。本轮结束后自动生效。
          </BotBubble>
        )}

        {step >= 8 && (
          <>
            <SystemDivider text="已保存快照 apply/13 · 进程平滑重启完成" />
            <BotBubble delayed>
              每日 commit 报告已生效！每天 19:00 会自动汇总当日所有 commit diff 并发送到企业微信群。
            </BotBubble>
          </>
        )}
      </>
    );
  },
};

const opsKnowledgeScenario: ScenarioDefinition = {
  id: 'ops-outline-mcp',
  channelTitle: '# 运维部 · bearbot',
  steps: [
    {
      tag: '01 · 接入知识库',
      title: '传入 Outline 地址与占位令牌配置 MCP',
      caption: '运维管理员把内部 Outline 地址和凭据库占位令牌发到群里，让 bearbot 配置 MCP。',
      durationMs: 1500,
    },
    {
      tag: '02 · 配置与检查',
      title: '写入 MCP 配置并运行试运行校验',
      caption: 'agent 写入 Outline MCP 配置并执行 check，配置文件中只保存 bbv1_ 占位令牌。',
      durationMs: 800,
    },
    {
      tag: '03 · 登记应用',
      title: '检查通过，安排在回合结束后重启生效',
      caption: '真实 API Key 由 bearbot-vault 在出站请求时透明替换，检查通过后等待本轮结束应用。',
      durationMs: 1150,
    },
    {
      tag: '04 · 快照与生效',
      title: '保存快照并热加载 Outline MCP',
      caption: '守护进程创建快照 apply/18 并重启后，Outline 知识库检索与写入工具自动挂载进会话。',
      durationMs: 1550,
    },
    {
      tag: '05 · 发起查询',
      title: '在群里自然语言查询服务器连接信息',
      caption: '运维成员直接询问目标机器的 SSH 信息，无需翻找零散文档或手动查找资产表。',
      durationMs: 1300,
    },
    {
      tag: '06 · 检索知识库',
      title: '调用 Outline MCP 实时检索资产清单',
      caption: 'bearbot 通过已挂载的 Outline MCP 检索《生产服务器清单》，定位目标机器条目。',
      durationMs: 1100,
    },
    {
      tag: '07 · 返回信息',
      title: '直接提取结构化 SSH 与跳板机信息',
      caption: 'bearbot 提取出目标机器的跳板机命令与机房机柜位置，直接发回运维群聊。',
      durationMs: 2100,
    },
    {
      tag: '08 · 部署后登记',
      title: '配置完服务后顺手发群发起变更登记',
      caption: '运维人员配好服务后顺手把端口和负责人发到群里，交给 bearbot 更新知识库。',
      durationMs: 1500,
    },
    {
      tag: '09 · 写入文档',
      title: '通过 Outline MCP 自动更新资产记录',
      caption: 'bearbot 将新增服务、监听端口与负责人写入《生产服务器清单》对应条目。',
      durationMs: 1100,
    },
    {
      tag: '10 · 登记完成',
      title: '团队知识库与线上变更保持同步',
      caption: 'bearbot 回传更新后的文档条目，查库、部署与资产登记在同一个群聊里一次闭环。',
      durationMs: 1800,
    },
  ],
  renderMessages(step, stepElapsedMs) {
    return (
      <>
        <div className="text-center text-[11px] text-fd-muted-foreground">今天 15:10</div>

        <UserBubble sender="chen · 运维管理员" animate={false} hint={<VaultTokenHint />}>
          bb, 帮我配一下公司 Outline 知识库 MCP，地址 https://wiki.internal.example，token 是{' '}
          <VaultTokenPill token="bbv1_outline_3a7e1c" />
        </UserBubble>

        {step === 1 && <ThinkingIndicator text="正在写入 Outline MCP 配置并执行 check" />}

        {step >= 2 && (
          <BotBubble
            extra={
              <div className="animate-chat-msg-delay w-full max-w-md rounded-2xl border border-fd-border bg-fd-card p-3.5 shadow-2xs">
                <div className="flex items-center justify-between gap-2 text-[11px] text-fd-muted-foreground">
                  <span className="inline-flex items-center gap-1.5 font-medium text-fd-foreground">
                    <BookOpen className="size-3.5 text-fd-primary" />
                    outline-mcp
                  </span>
                  <CheckBadge />
                </div>
                <div className="mt-2 flex flex-wrap items-center gap-2 font-mono text-[11px] text-fd-muted-foreground">
                  <span className="rounded bg-fd-muted px-2 py-0.5 text-fd-foreground">
                    wiki.internal.example
                  </span>
                  <span className="rounded bg-amber-500/15 px-2 py-0.5 text-amber-700 dark:text-amber-300">
                    bbv1_outline_3a7e1c
                  </span>
                </div>
              </div>
            }
          >
            好的，Outline MCP 已配置完成并通过检查，本轮结束后重启生效。
          </BotBubble>
        )}

        {step >= 3 && (
          <>
            <SystemDivider text="已保存快照 apply/18 · 进程平滑重启完成" />
            <BotBubble delayed>
              Outline 知识库 MCP 已生效，现在可以直接检索和更新运维文档了。
            </BotBubble>
          </>
        )}

        {step === 3 && stepElapsedMs >= 700 && (
          <UserTypingSkeleton sender="zhou · 运维工程师" lines={1} />
        )}

        {step >= 4 && (
          <UserBubble sender="zhou · 运维工程师" tone="secondary">
            bb, 查一下 prod-gpu-02 这台机器的 SSH 连接信息
          </UserBubble>
        )}

        {step === 5 && <ThinkingIndicator text="正在通过 Outline MCP 检索 prod-gpu-02" />}

        {step >= 6 && (
          <BotBubble
            extra={
              <div className="animate-chat-msg-delay w-full max-w-md rounded-2xl border border-fd-border bg-fd-card p-3.5 shadow-2xs">
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="inline-flex items-center gap-1.5 font-mono font-semibold text-fd-foreground">
                    <Server className="size-3.5 text-fd-primary" />
                    prod-gpu-02
                  </span>
                  <span className="text-[11px] text-fd-muted-foreground">华东二区 · 机柜 B04</span>
                </div>
                <code className="mt-2 block overflow-x-auto rounded-lg bg-fd-muted px-2.5 py-1.5 font-mono text-xs text-fd-foreground">
                  ssh -J ops@bastion.internal ops@10.24.8.19 -p 2222
                </code>
              </div>
            }
          >
            在《生产服务器清单》中找到了 prod-gpu-02 的连接信息：
          </BotBubble>
        )}

        {((step === 6 && stepElapsedMs >= 1050) || step >= 7) && (
          <div className="animate-chat-divider text-center text-[11px] text-fd-muted-foreground">
            今天 15:28
          </div>
        )}

        {step === 6 && stepElapsedMs >= 1050 && (
          <UserTypingSkeleton sender="zhou · 运维工程师" lines={2} />
        )}

        {step >= 7 && (
          <UserBubble sender="zhou · 运维工程师" tone="secondary">
            连上去把推理网关配好了，监听 8443，负责人写我，顺手帮我登记进知识库
          </UserBubble>
        )}

        {step === 8 && <ThinkingIndicator text="正在通过 Outline MCP 更新《生产服务器清单》" />}

        {step >= 9 && (
          <BotBubble
            extra={
              <div className="animate-chat-msg-delay inline-flex flex-wrap items-center gap-2 rounded-xl border border-fd-border bg-fd-card px-3 py-1.5 text-[11px] text-fd-muted-foreground">
                <span className="inline-flex items-center gap-1 font-medium text-emerald-700 dark:text-emerald-300">
                  <CheckCircle2 className="size-3" />
                  已更新 Outline 文档
                </span>
                <span>·</span>
                <span className="font-mono text-fd-foreground">
                  prod-gpu-02 / 推理网关 :8443 (@zhou)
                </span>
              </div>
            }
          >
            已登记完成！已在《生产服务器清单 / prod-gpu-02》补充了推理网关服务与负责人记录。
          </BotBubble>
        )}
      </>
    );
  },
};

const SCENARIOS: ScenarioDefinition[] = [giteaScenario, opsKnowledgeScenario];

interface ExitingSnapshot {
  scenarioIndex: number;
  elapsedMs: number;
  runId: number;
  key: number;
}

export function HomeScenario() {
  const containerRef = useRef<HTMLDivElement>(null);
  const [scenarioIndex, setScenarioIndex] = useState(0);
  const [elapsedMs, setElapsedMs] = useState(0);
  const [runId, setRunId] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [staticView, setStaticView] = useState(false);
  const [autoAdvance, setAutoAdvance] = useState(true);
  const [hasEnteredViewport, setHasEnteredViewport] = useState(false);
  const [reducedMotion, setReducedMotion] = useState(false);
  const [exiting, setExiting] = useState<ExitingSnapshot | null>(null);
  const [transitionKey, setTransitionKey] = useState(0);

  const scenario = SCENARIOS[scenarioIndex];
  const nextScenarioIndex = (scenarioIndex + 1) % SCENARIOS.length;
  const standbyScenario = SCENARIOS[nextScenarioIndex];
  const { total } = computeStepTimings(scenario.steps);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      const lastIndex = SCENARIOS.length - 1;
      setReducedMotion(true);
      setScenarioIndex(lastIndex);
      setElapsedMs(computeStepTimings(SCENARIOS[lastIndex].steps).total);
      setIsPlaying(false);
      setStaticView(true);
      setAutoAdvance(false);
    }
  }, []);

  // 第一次呈现进入视口时开始播放
  useEffect(() => {
    if (hasEnteredViewport || reducedMotion) return;
    const node = containerRef.current;
    if (!node || typeof IntersectionObserver === 'undefined') {
      setHasEnteredViewport(true);
      setIsPlaying(true);
      return;
    }

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setHasEnteredViewport(true);
          setIsPlaying(true);
          observer.disconnect();
        }
      },
      { threshold: 0.25 },
    );

    observer.observe(node);
    return () => observer.disconnect();
  }, [hasEnteredViewport, reducedMotion]);

  const switchToScenario = useCallback(
    (nextIndex: number, mode: 'auto' | 'manual') => {
      const normalized = ((nextIndex % SCENARIOS.length) + SCENARIOS.length) % SCENARIOS.length;
      const targetTotal = computeStepTimings(SCENARIOS[normalized].steps).total;

      setExiting({
        scenarioIndex,
        elapsedMs,
        runId,
        key: Date.now() + Math.random(),
      });
      setScenarioIndex(normalized);
      setRunId((prev) => prev + 1);
      setTransitionKey((prev) => prev + 1);
      setHasEnteredViewport(true);

      if (mode === 'auto' && !reducedMotion) {
        setElapsedMs(0);
        setIsPlaying(true);
        setStaticView(false);
      } else {
        // 手动切换不自动重播，直接静态呈现目标场景末尾
        setElapsedMs(targetTotal);
        setIsPlaying(false);
        setStaticView(true);
        setAutoAdvance(false);
      }
    },
    [scenarioIndex, elapsedMs, runId, reducedMotion],
  );

  useEffect(() => {
    if (!exiting) return;
    const timer = window.setTimeout(() => {
      setExiting(null);
    }, 430);
    return () => window.clearTimeout(timer);
  }, [exiting]);

  // 线性播放推进；仅在初次自动连播时由第一个场景切到第二个场景，两个都播完后停在第二个场景末尾
  useEffect(() => {
    if (!isPlaying || reducedMotion) return;

    if (elapsedMs >= total) {
      if (autoAdvance && scenarioIndex < SCENARIOS.length - 1) {
        const timer = window.setTimeout(() => {
          switchToScenario(scenarioIndex + 1, 'auto');
        }, 750);
        return () => window.clearTimeout(timer);
      }
      setIsPlaying(false);
      setAutoAdvance(false);
      return;
    }

    let frameId = 0;
    let lastTime = performance.now();

    const tick = (now: number) => {
      const delta = now - lastTime;
      lastTime = now;
      setElapsedMs((prev) => Math.min(total, prev + delta));
      frameId = window.requestAnimationFrame(tick);
    };

    frameId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(frameId);
  }, [isPlaying, reducedMotion, autoAdvance, elapsedMs >= total, total, scenarioIndex, switchToScenario]);

  function handleReplay() {
    setElapsedMs(0);
    setRunId((prev) => prev + 1);
    setHasEnteredViewport(true);
    setAutoAdvance(false);
    setStaticView(reducedMotion);
    setIsPlaying(!reducedMotion);
  }

  function handleSeekRatio(ratio: number) {
    setElapsedMs(ratio * total);
    setHasEnteredViewport(true);
  }

  return (
    <div ref={containerRef} className="w-full">
      {/* 聊天窗口堆叠区：留出右上角偏移空间展示待命候选窗口 */}
      <div className="relative pt-4 pr-4">
        {/* 后方待命候选窗口：画大一圈、叠加高斯模糊并向右上角偏移 */}
        <div
          aria-hidden
          onClick={() => switchToScenario(nextScenarioIndex, 'manual')}
          className="absolute top-4 right-4 bottom-0 left-0 z-0 origin-center translate-x-4 -translate-y-4 scale-[1.018] cursor-pointer transition-transform duration-300 hover:translate-x-4.5 hover:-translate-y-4.5"
        >
          <ScenarioWindow
            scenario={standbyScenario}
            elapsedMs={0}
            runId={0}
            interactive={false}
            standby
          />
        </div>

        {/* 退出层：前景窗口向后方待命位淡出（静态快照，不重播消息动画或滚动） */}
        {exiting && (
          <div
            key={exiting.key}
            aria-hidden
            className="animate-scenario-exit pointer-events-none absolute top-4 right-4 bottom-0 left-0 z-20"
          >
            <ScenarioWindow
              scenario={SCENARIOS[exiting.scenarioIndex]}
              elapsedMs={exiting.elapsedMs}
              runId={exiting.runId}
              interactive={false}
              staticView
            />
          </div>
        )}

        {/* 当前活跃窗口：从右上角待命位清晰滑入前景 */}
        <div
          key={transitionKey}
          className={`relative z-10 ${transitionKey > 0 ? 'animate-scenario-enter' : ''}`}
        >
          <ScenarioWindow
            scenario={scenario}
            elapsedMs={elapsedMs}
            runId={runId}
            staticView={staticView}
            onPrevScenario={() => switchToScenario(scenarioIndex - 1, 'manual')}
            onNextScenario={() => switchToScenario(scenarioIndex + 1, 'manual')}
            onReplay={handleReplay}
          />
        </div>
      </div>

      {/* 与前景窗口对齐的固定高度线性进度条与旁注 */}
      <div className="pr-4">
        <ScenarioAnnotation
          scenario={scenario}
          elapsedMs={elapsedMs}
          onSeekRatio={handleSeekRatio}
        />
      </div>
    </div>
  );
}
