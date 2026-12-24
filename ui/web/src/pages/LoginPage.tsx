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
import { AlertBanner } from "../components/AlertBanner";
import { iconHtml } from "../components/iconHtml";
import { useNowTick } from "../components/session/useNowTick";
import { ThemeCycleButton } from "../components/ThemeSelector";
import { LanguageCycleButton } from "../components/LanguageSelector";
import { TonalCard } from "../components/TonalCard";
import { errMsg } from "../hooks/errMsg";
import { useCopyFeedback } from "../hooks/useCopyFeedback";
import { useI18n } from "../i18n";

interface LoginPageProps {
  config: AuthConfig;
  onAuthenticated: () => void;
}

export const LoginPage: React.FC<LoginPageProps> = ({ config, onAuthenticated }) => {
  const { t } = useI18n();
  const [tab, setTab] = useState<"login" | "register">(
    config.passkeyEnabled && config.hasPasskeys ? "login" : "register",
  );
  const defaultDeviceName = (() => {
    const ua = navigator.userAgent;
    if (ua.includes("iPhone") || ua.includes("iPad")) return t("login.device.ios");
    if (ua.includes("Android")) return t("login.device.android");
    if (ua.includes("Macintosh")) return t("login.device.mac");
    if (ua.includes("Windows")) return t("login.device.windows");
    if (ua.includes("Linux")) return t("login.device.linux");
    return t("login.device.default");
  })();
  const [deviceNameInput, setDeviceNameInput] = useState<string | null>(null);
  const deviceName = deviceNameInput ?? defaultDeviceName;
  const [challenge, setChallenge] = useState<ChallengeInfo | null>(null);
  const nowMs = useNowTick(1000);
  const [busy, setBusy] = useState(false);
  const { copied, copy } = useCopyFeedback(2000);
  const [error, setError] = useState<string | null>(null);
  const pollAbort = useRef<AbortController | null>(null);

  useEffect(() => () => pollAbort.current?.abort(), []);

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
        setError(errMsg(e));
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
        body: { deviceName: deviceName.trim() || t("login.device.default") },
      });
      setChallenge(ch);
      void pollChallenge(ch);
    } catch (e) {
      setError(errMsg(e));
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
      setError(errMsg(e));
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
      setError(errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  const approveCmd = challenge?.token ? `bearbotd ui approve ${challenge.token}` : "";
  const remainingSec = challenge ? Math.max(0, Math.ceil((challenge.expiresAt - nowMs) / 1000)) : 0;

  const renderChallengeBox = (purpose: "passkey_register" | "token_login", waitingText: string) => (
    <div className="space-y-3">
      <div className="rounded-2xl bg-md-surface-container p-4">
        <div className="flex items-center justify-between gap-2 text-xs text-md-on-surface-variant">
          <span className="flex items-center gap-1.5">
            <Terminal className="h-3.5 w-3.5 shrink-0" />
            {t("login.approvePrompt")}
          </span>
          <span className="shrink-0 font-mono tabular-nums">
            {challenge?.status === "expired" || remainingSec === 0 ? t("login.expired") : t("login.remaining", { sec: remainingSec })}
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
            ariaLabel={t("login.copyCommand")}
            title={t("login.copyCommand")}
            onClick={() => void copy(approveCmd)}
          />
        </div>
      </div>
      {challenge?.status === "expired" || remainingSec === 0 ? (
        <Button variant="tonal" className="w-full" onClick={() => void startTokenChallenge(purpose)}>
          {t("login.regenerateToken")}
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
      <div className="absolute right-4 top-4 flex items-center gap-1.5 sm:right-6 sm:top-6">
        <LanguageCycleButton showLabel />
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
                {t("login.title", { name: config.rpName })}
              </h1>
              <p className="mt-0.5 text-xs text-md-on-surface-variant">
                {config.passkeyEnabled ? t("login.subtitlePasskey") : t("login.subtitleCli")}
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
                ariaLabel={t("login.method")}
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
                <ButtonGroupItem value="login" label={t("login.tabLogin")} />
                <ButtonGroupItem value="register" label={t("login.tabRegister")} />
              </ButtonGroup>
            </div>
          )}

          {error && <AlertBanner className="mt-4 py-3 leading-relaxed">{error}</AlertBanner>}

          {config.passkeyEnabled && tab === "login" && (
            <div className="mt-6 space-y-4">
              {!config.hasPasskeys ? (
                <div className="rounded-2xl bg-md-warning-container p-4 text-xs leading-relaxed text-md-on-warning-container">
                  {t("login.noPasskeys")}
                </div>
              ) : (
                <p className="text-sm leading-relaxed text-md-on-surface-variant">
                  {t("login.passkeyCount", { count: config.passkeyCount })}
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
                {t("login.withPasskey")}
              </Button>
            </div>
          )}

          {config.passkeyEnabled && tab === "register" && (
            <div className="mt-6 space-y-4">
              {!challenge ? (
                <>
                  <TextField
                    variant="filled"
                    label={t("login.deviceName")}
                    placeholder={t("login.devicePlaceholder")}
                    maxlength={64}
                    value={deviceName}
                    className="w-full"
                    onInput={(e) => setDeviceNameInput(e.detail.value)}
                  />
                  <Button
                    variant="filled"
                    disabled={busy}
                    loading={busy}
                    icon={iconHtml(KeyRound, 18)}
                    onClick={() => void startTokenChallenge("passkey_register")}
                    className="w-full"
                  >
                    {t("login.generateRegisterToken")}
                  </Button>
                </>
              ) : challenge.status === "approved" ? (
                <div className="space-y-4">
                  <div className="flex items-center gap-2.5 rounded-2xl bg-md-success-container p-4 text-sm text-md-on-success-container">
                    <ShieldCheck className="h-5 w-5 shrink-0" />
                    <span>{t("login.approved")}</span>
                  </div>
                  <Button
                    variant="filled"
                    disabled={busy}
                    loading={busy}
                    icon={iconHtml(Fingerprint, 18)}
                    onClick={() => void handleCreatePasskey()}
                    className="w-full"
                  >
                    {t("login.createPasskey")}
                  </Button>
                </div>
              ) : (
                renderChallengeBox("passkey_register", t("login.waitingCli"))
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
                  {t("login.generateLoginToken")}
                </Button>
              ) : (
                renderChallengeBox("token_login", t("login.waitingLogin"))
              )}
            </div>
          )}
        </div>
      </TonalCard>
    </div>
  );
};
