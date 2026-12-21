import React, { useEffect, useRef, useState } from "react";
import { startAuthentication, startRegistration } from "@simplewebauthn/browser";
import { Activity, Check, Copy, Fingerprint, KeyRound, Loader2, ShieldCheck, Terminal } from "lucide-react";
import { apiRequest } from "../api/client";
import type { AuthConfig, ChallengeInfo } from "../api/types";

interface LoginPageProps {
  config: AuthConfig;
  onAuthenticated: () => void;
}

export const LoginPage: React.FC<LoginPageProps> = ({ config, onAuthenticated }) => {
  const [tab, setTab] = useState<"login" | "register">(config.passkeyEnabled && config.hasPasskeys ? "login" : "register");
  const [deviceName, setDeviceName] = useState(() => {
    const ua = navigator.userAgent;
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
      const options = await apiRequest<Parameters<typeof startAuthentication>[0]["optionsJSON"]>("/auth/passkey/login/begin", {
        method: "POST",
      });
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
      const options = await apiRequest<Parameters<typeof startRegistration>[0]["optionsJSON"]>("/auth/passkey/register/begin", {
        method: "POST",
        body: { challengeId: challenge.id },
      });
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

  return (
    <div className="flex min-h-screen items-center justify-center bg-slate-100 p-4 dark:bg-slate-950">
      <div className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-7 shadow-lg dark:border-slate-800 dark:bg-slate-900">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-sky-600 text-white">
            <Activity className="h-5 w-5" />
          </div>
          <div>
            <h1 className="text-lg font-bold text-slate-900 dark:text-slate-100">{config.rpName} 控制台</h1>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              {config.passkeyEnabled ? "Passkey 与 CLI 审批认证" : "CLI 一次性令牌认证"}
            </p>
          </div>
        </div>

        {config.passkeyEnabled && (
          <div className="mt-6 grid grid-cols-2 rounded-lg bg-slate-100 p-1 text-sm dark:bg-slate-800">
            <button
              type="button"
              onClick={() => {
                stopPolling();
                setChallenge(null);
                setError(null);
                setTab("login");
              }}
              className={`rounded-md py-1.5 font-medium transition ${
                tab === "login"
                  ? "bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-slate-100"
                  : "text-slate-600 dark:text-slate-400"
              }`}
            >
              Passkey 登录
            </button>
            <button
              type="button"
              onClick={() => {
                stopPolling();
                setChallenge(null);
                setError(null);
                setTab("register");
              }}
              className={`rounded-md py-1.5 font-medium transition ${
                tab === "register"
                  ? "bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-slate-100"
                  : "text-slate-600 dark:text-slate-400"
              }`}
            >
              注册新设备
            </button>
          </div>
        )}

        {error && (
          <div className="mt-4 rounded-lg border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs text-rose-700 dark:border-rose-900/60 dark:bg-rose-950/50 dark:text-rose-300">
            {error}
          </div>
        )}

        {config.passkeyEnabled && tab === "login" && (
          <div className="mt-6 space-y-4">
            {!config.hasPasskeys ? (
              <div className="rounded-lg border border-amber-200 bg-amber-50 p-3.5 text-xs text-amber-800 dark:border-amber-900/50 dark:bg-amber-950/40 dark:text-amber-200">
                当前还没有已注册的 Passkey 设备，请切换至「注册新设备」并通过命令行审批完成首次绑定。
              </div>
            ) : (
              <p className="text-sm text-slate-600 dark:text-slate-400">
                已注册 {config.passkeyCount} 台设备，点击下方按钮使用系统生物识别或安全密钥登录。
              </p>
            )}
            <button
              type="button"
              disabled={busy || !config.hasPasskeys}
              onClick={handlePasskeyLogin}
              className="flex w-full items-center justify-center gap-2 rounded-xl bg-sky-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-sky-700 disabled:opacity-50"
            >
              {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Fingerprint className="h-4 w-4" />}
              使用 Passkey 登录
            </button>
          </div>
        )}

        {config.passkeyEnabled && tab === "register" && (
          <div className="mt-6 space-y-4">
            {!challenge ? (
              <>
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">设备名称</label>
                  <input
                    type="text"
                    value={deviceName}
                    onChange={(e) => setDeviceName(e.target.value)}
                    maxLength={64}
                    placeholder="例如 MacBook Pro"
                    className="mt-1.5 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm outline-none focus:border-sky-500 dark:border-slate-700 dark:bg-slate-950"
                  />
                </div>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => startTokenChallenge("passkey_register")}
                  className="flex w-full items-center justify-center gap-2 rounded-xl bg-sky-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-sky-700 disabled:opacity-50"
                >
                  {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <KeyRound className="h-4 w-4" />}
                  生成注册审批令牌
                </button>
              </>
            ) : challenge.status === "approved" ? (
              <div className="space-y-4">
                <div className="flex items-center gap-2 rounded-lg border border-emerald-200 bg-emerald-50 p-3.5 text-sm text-emerald-800 dark:border-emerald-900/60 dark:bg-emerald-950/40 dark:text-emerald-200">
                  <ShieldCheck className="h-5 w-5 shrink-0" />
                  <span>CLI 审批已通过，请点击下方按钮完成 Passkey 绑定。</span>
                </div>
                <button
                  type="button"
                  disabled={busy}
                  onClick={handleCreatePasskey}
                  className="flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
                >
                  {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Fingerprint className="h-4 w-4" />}
                  创建 Passkey
                </button>
              </div>
            ) : (
              <div className="space-y-3">
                <div className="rounded-lg border border-slate-200 bg-slate-50 p-3.5 dark:border-slate-800 dark:bg-slate-950">
                  <div className="flex items-center justify-between text-xs text-slate-500">
                    <span className="flex items-center gap-1">
                      <Terminal className="h-3.5 w-3.5" />
                      请在终端执行以下命令批准
                    </span>
                    <span className="font-mono tabular-nums">
                      {challenge.status === "expired" || remainingSec === 0 ? "已过期" : `剩余 ${remainingSec}s`}
                    </span>
                  </div>
                  <div className="mt-2 flex items-center gap-2">
                    <code className="flex-1 overflow-x-auto rounded bg-slate-900 px-2.5 py-2 font-mono text-xs text-sky-300">
                      {approveCmd}
                    </code>
                    <button
                      type="button"
                      onClick={copyCommand}
                      className="rounded-lg border border-slate-200 bg-white p-2 text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300"
                      title="复制命令"
                    >
                      {copied ? <Check className="h-4 w-4 text-emerald-500" /> : <Copy className="h-4 w-4" />}
                    </button>
                  </div>
                </div>
                {challenge.status === "expired" || remainingSec === 0 ? (
                  <button
                    type="button"
                    onClick={() => startTokenChallenge("passkey_register")}
                    className="w-full rounded-lg border border-slate-300 py-2 text-xs font-medium hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800"
                  >
                    重新生成令牌
                  </button>
                ) : (
                  <div className="flex items-center justify-center gap-2 text-xs text-slate-500">
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    正在等待命令行审批...
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {!config.passkeyEnabled && (
          <div className="mt-6 space-y-4">
            {!challenge ? (
              <button
                type="button"
                disabled={busy}
                onClick={() => startTokenChallenge("token_login")}
                className="flex w-full items-center justify-center gap-2 rounded-xl bg-sky-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-sky-700 disabled:opacity-50"
              >
                {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Terminal className="h-4 w-4" />}
                生成一次性登录令牌
              </button>
            ) : (
              <div className="space-y-3">
                <div className="rounded-lg border border-slate-200 bg-slate-50 p-3.5 dark:border-slate-800 dark:bg-slate-950">
                  <div className="flex items-center justify-between text-xs text-slate-500">
                    <span className="flex items-center gap-1">
                      <Terminal className="h-3.5 w-3.5" />
                      请在终端执行以下命令批准登录
                    </span>
                    <span className="font-mono tabular-nums">
                      {challenge.status === "expired" || remainingSec === 0 ? "已过期" : `剩余 ${remainingSec}s`}
                    </span>
                  </div>
                  <div className="mt-2 flex items-center gap-2">
                    <code className="flex-1 overflow-x-auto rounded bg-slate-900 px-2.5 py-2 font-mono text-xs text-sky-300">
                      {approveCmd}
                    </code>
                    <button
                      type="button"
                      onClick={copyCommand}
                      className="rounded-lg border border-slate-200 bg-white p-2 text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300"
                    >
                      {copied ? <Check className="h-4 w-4 text-emerald-500" /> : <Copy className="h-4 w-4" />}
                    </button>
                  </div>
                </div>
                {challenge.status === "expired" || remainingSec === 0 ? (
                  <button
                    type="button"
                    onClick={() => startTokenChallenge("token_login")}
                    className="w-full rounded-lg border border-slate-300 py-2 text-xs font-medium hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800"
                  >
                    重新生成令牌
                  </button>
                ) : (
                  <div className="flex items-center justify-center gap-2 text-xs text-slate-500">
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    审批通过后将自动进入控制台...
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
