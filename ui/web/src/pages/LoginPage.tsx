import React, { useEffect, useRef, useState } from "react";
import { startAuthentication, startRegistration } from "@simplewebauthn/browser";
import { Check, Copy, Fingerprint, KeyRound, ShieldCheck, Terminal } from "lucide-react";
import {
  Button,
  ButtonGroup,
  ButtonGroupItem,
  IconButton,
  LoadingIndicator,
  TextField,
} from "material/react";
import { apiRequest } from "../api/client";
import type { AuthConfig, ChallengeInfo } from "../api/types";
import { iconHtml } from "../components/iconHtml";
import { ThemeCycleButton } from "../components/ThemeSelector";
import { TonalCard } from "../components/TonalCard";

interface LoginPageProps {
  config: AuthConfig;
  onAuthenticated: () => void;
}

export const LoginPage: React.FC<LoginPageProps> = ({ config, onAuthenticated }) => {
  const [tab, setTab] = useState<"login" | "register">(
    config.passkeyEnabled && config.hasPasskeys ? "login" : "register",
  );
  const [deviceName, setDeviceName] = useState(() => {
    const ua = navigator.userAgent;
    if (ua.includes("iPhone") || ua.includes("iPad")) return "iOS 浏览器";
    if (ua.includes("Android")) return "Android 浏览器";
    if (ua.includes("Macintosh")) return "Mac 浏览器";
    if (ua.includes("Windows")) return "Windows 浏览器";
    if (ua.includes("Linux")) return "Linux 浏览器";
    return "管理员设备";
  });
  const [challenge, setChallenge] = useState<ChallengeInfo | null>(null);
  const [nowMs, setNowMs] = useState(Date.now());
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pollAbort = useRef<AbortController | null>(null);

  useEffect(() => {
    const t = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, []);

  useEffect(() => {
    return () => {
      pollAbort.current?.abort();
    };
  }, []);

  const stopPolling = () => {
    pollAbort.current?.abort();
    pollAbort.current = null;
  };

  const pollChallenge = async (ch: ChallengeInfo) => {
    stopPolling();
    const ctrl = new AbortController();
    pollAbort.current = ctrl;
    while (!ctrl.signal.aborted) {
      try {
        const res = await apiRequest<ChallengeInfo>(`/auth/challenges/${encodeURIComponent(ch.id)}/wait`, {
          signal: ctrl.signal,
        });
        setChallenge((prev) => (prev ? { ...prev, ...res } : res));
        if (res.authenticated) {
          onAuthenticated();
          return;
        }
        if (res.status === "approved" || res.status === "expired" || res.status === "consumed") {
          return;
        }
      } catch (e) {
        if (ctrl.signal.aborted) return;
        setError(e instanceof Error ? e.message : String(e));
        return;
      }
    }
  };

  const startTokenChallenge = async (purpose: "passkey_register" | "token_login") => {
    setError(null);
    setBusy(true);
    try {
      const path = purpose === "passkey_register" ? "/auth/passkey/register/challenge" : "/auth/token/challenge";
      const ch = await apiRequest<ChallengeInfo>(path, {
        method: "POST",
        body: { deviceName: deviceName.trim() || "管理员设备" },
      });
      setChallenge(ch);
      void pollChallenge(ch);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const handlePasskeyLogin = async () => {
    setError(null);
    setBusy(true);
    try {
      const options = await apiRequest<Parameters<typeof startAuthentication>[0]["optionsJSON"]>(
        "/auth/passkey/login/begin",
        { method: "POST" },
      );
      const assertion = await startAuthentication({ optionsJSON: options });
      await apiRequest("/auth/passkey/login/finish", { method: "POST", body: assertion });
      onAuthenticated();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleCreatePasskey = async () => {
    if (!challenge) return;
    setError(null);
    setBusy(true);
    try {
      const options = await apiRequest<Parameters<typeof startRegistration>[0]["optionsJSON"]>(
        "/auth/passkey/register/begin",
        {
          method: "POST",
          body: { challengeId: challenge.id },
        },
      );
      const attestation = await startRegistration({ optionsJSON: options });
      await apiRequest("/auth/passkey/register/finish", { method: "POST", body: attestation });
      onAuthenticated();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const approveCmd = challenge?.token ? `bearbotd ui approve ${challenge.token}` : "";
  const remainingSec = challenge ? Math.max(0, Math.ceil((challenge.expiresAt - nowMs) / 1000)) : 0;

  const copyCommand = async () => {
    if (!approveCmd) return;
    await navigator.clipboard.writeText(approveCmd);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 2000);
  };

  const renderChallengeBox = (purpose: "passkey_register" | "token_login", waitingText: string) => (
    <div className="space-y-3">
      <div className="rounded-2xl bg-md-surface-container p-4">
        <div className="flex items-center justify-between gap-2 text-xs text-md-on-surface-variant">
          <span className="flex items-center gap-1.5">
            <Terminal className="h-3.5 w-3.5 shrink-0" />
            请在终端执行以下命令批准
          </span>
          <span className="shrink-0 font-mono tabular-nums">
            {challenge?.status === "expired" || remainingSec === 0 ? "已过期" : `剩余 ${remainingSec}s`}
          </span>
        </div>
        <div className="mt-2.5 flex items-center gap-2">
          <code className="min-w-0 flex-1 overflow-x-auto rounded-xl bg-md-terminal-bg px-3 py-2.5 font-mono text-xs text-[#96ccff]">
            {approveCmd}
          </code>
          <IconButton
            variant="tonal"
            size="s"
            icon={iconHtml(copied ? Check : Copy, 18)}
            ariaLabel="复制命令"
            title="复制命令"
            onClick={() => void copyCommand()}
          />
        </div>
      </div>
      {challenge?.status === "expired" || remainingSec === 0 ? (
        <Button variant="tonal" className="w-full" onClick={() => void startTokenChallenge(purpose)}>
          重新生成令牌
        </Button>
      ) : (
        <div className="flex items-center justify-center gap-2 py-1 text-xs text-md-on-surface-variant">
          <LoadingIndicator size={20} />
          <span>{waitingText}</span>
        </div>
      )}
    </div>
  );

  return (
    <div className="relative flex min-h-dvh flex-col items-center justify-center bg-md-surface px-4 py-8 text-md-on-surface">
      <div className="absolute right-4 top-4 sm:right-6 sm:top-6">
        <ThemeCycleButton showLabel />
      </div>

      <TonalCard tone="low" padding="lg" className="w-full max-w-md rounded-[28px]!">
        <div className="p-1 sm:p-2">
          <div className="flex items-center gap-3.5">
            <img
              src="/ui/icons/icon-192.png"
              alt="bearbot"
              className="h-12 w-12 shrink-0 rounded-2xl object-cover"
            />
            <div className="min-w-0">
              <h1 className="truncate text-xl font-semibold tracking-tight text-md-on-surface">
                {config.rpName} 控制台
              </h1>
              <p className="mt-0.5 text-xs text-md-on-surface-variant">
                {config.passkeyEnabled ? "Passkey 与 CLI 审批认证" : "CLI 一次性令牌认证"}
              </p>
            </div>
          </div>

          {config.passkeyEnabled && (
            <div className="mt-6">
              <ButtonGroup
                kind="connected"
                variant="tonal"
                selection="single"
                required
                size="s"
                equalWidth
                ariaLabel="登录方式"
                value={tab}
                className="w-full"
                onChange={(e) => {
                  const next = e.detail.value;
                  if (next === "login" || next === "register") {
                    stopPolling();
                    setChallenge(null);
                    setError(null);
                    setTab(next);
                  }
                }}
              >
                <ButtonGroupItem value="login" label="Passkey 登录" />
                <ButtonGroupItem value="register" label="注册新设备" />
              </ButtonGroup>
            </div>
          )}

          {error && (
            <div className="mt-4 rounded-2xl bg-md-error-container px-4 py-3 text-xs leading-relaxed text-md-on-error-container">
              {error}
            </div>
          )}

          {config.passkeyEnabled && tab === "login" && (
            <div className="mt-6 space-y-4">
              {!config.hasPasskeys ? (
                <div className="rounded-2xl bg-md-warning-container p-4 text-xs leading-relaxed text-md-on-warning-container">
                  当前还没有已注册的 Passkey 设备，请切换至「注册新设备」并通过命令行审批完成首次绑定。
                </div>
              ) : (
                <p className="text-sm leading-relaxed text-md-on-surface-variant">
                  已注册 {config.passkeyCount} 台设备，点击下方按钮使用系统生物识别或安全密钥登录。
                </p>
              )}
              <Button
                variant="filled"
                disabled={busy || !config.hasPasskeys}
                loading={busy}
                icon={iconHtml(Fingerprint, 18)}
                onClick={() => void handlePasskeyLogin()}
                className="w-full"
              >
                使用 Passkey 登录
              </Button>
            </div>
          )}

          {config.passkeyEnabled && tab === "register" && (
            <div className="mt-6 space-y-4">
              {!challenge ? (
                <>
                  <TextField
                    variant="filled"
                    label="设备名称"
                    placeholder="例如 MacBook Pro"
                    maxlength={64}
                    value={deviceName}
                    className="w-full"
                    onInput={(e) => setDeviceName(e.detail.value)}
                  />
                  <Button
                    variant="filled"
                    disabled={busy}
                    loading={busy}
                    icon={iconHtml(KeyRound, 18)}
                    onClick={() => void startTokenChallenge("passkey_register")}
                    className="w-full"
                  >
                    生成注册审批令牌
                  </Button>
                </>
              ) : challenge.status === "approved" ? (
                <div className="space-y-4">
                  <div className="flex items-center gap-2.5 rounded-2xl bg-md-success-container p-4 text-sm text-md-on-success-container">
                    <ShieldCheck className="h-5 w-5 shrink-0" />
                    <span>CLI 审批已通过，请点击下方按钮完成 Passkey 绑定。</span>
                  </div>
                  <Button
                    variant="filled"
                    disabled={busy}
                    loading={busy}
                    icon={iconHtml(Fingerprint, 18)}
                    onClick={() => void handleCreatePasskey()}
                    className="w-full"
                  >
                    创建 Passkey
                  </Button>
                </div>
              ) : (
                renderChallengeBox("passkey_register", "正在等待命令行审批...")
              )}
            </div>
          )}

          {!config.passkeyEnabled && (
            <div className="mt-6 space-y-4">
              {!challenge ? (
                <Button
                  variant="filled"
                  disabled={busy}
                  loading={busy}
                  icon={iconHtml(Terminal, 18)}
                  onClick={() => void startTokenChallenge("token_login")}
                  className="w-full"
                >
                  生成一次性登录令牌
                </Button>
              ) : (
                renderChallengeBox("token_login", "审批通过后将自动进入控制台...")
              )}
            </div>
          )}
        </div>
      </TonalCard>
    </div>
  );
};
