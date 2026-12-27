import {
  ApiError,
  createBearbotClient,
  createWSManager,
  wsTopics,
  type OverviewResponse,
  type SubagentSummary,
  type ThreadSummary,
  type WSEvent,
  type WSStatus,
  type WorkflowSummary,
} from "@bearbot/ui-client";

const root = document.getElementById("app");
if (!root) {
  throw new Error("Missing #app container");
}

let wsStatus: WSStatus = "disconnected";
let overview: OverviewResponse | null = null;
let threads: ThreadSummary[] = [];
let subagents: SubagentSummary[] = [];
let workflows: WorkflowSummary[] = [];
let lastEvent = "";
let unsubscribes: Array<() => void> = [];

const ws = createWSManager({
  onRevoked: () => {
    void renderLogin("Session expired or revoked. Please sign in again.");
  },
});

const client = createBearbotClient({
  onUnauthorized: () => {
    teardownLive();
    void renderLogin("Session expired. Please sign in again.");
  },
});

function teardownLive(): void {
  for (const unsub of unsubscribes) unsub();
  unsubscribes = [];
  ws.stop();
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function renderDashboard(): void {
  const agentState = overview?.agent.state ?? "unknown";
  const platforms = overview?.platforms.map((p) => `${p.name}:${p.state}`).join(", ") || "none";
  const threadItems = threads
    .slice(0, 8)
    .map(
      (t) =>
        `<li><strong>${escapeHtml(t.channelName ?? t.channelId)}</strong> (${escapeHtml(t.platform)}) — ${escapeHtml(t.lastText)}</li>`,
    )
    .join("");

  root!.innerHTML = `
    <section>
      <h1>bearbot Custom UI</h1>
      <p>Agent: <strong>${escapeHtml(agentState)}</strong> | WebSocket: <strong>${escapeHtml(wsStatus)}</strong></p>
      <p>Platforms: ${escapeHtml(platforms)}</p>
      <p>Subagents: ${subagents.length} | Workflows: ${workflows.length}</p>
      ${lastEvent ? `<p>Last event: <code>${escapeHtml(lastEvent)}</code></p>` : ""}
      <button id="refresh-btn" type="button">Refresh</button>
      <button id="logout-btn" type="button">Logout</button>
      <h2>Recent Threads</h2>
      <ul>${threadItems || "<li>No threads yet</li>"}</ul>
    </section>
  `;

  document.getElementById("refresh-btn")?.addEventListener("click", () => {
    void loadDashboardData();
  });
  document.getElementById("logout-btn")?.addEventListener("click", async () => {
    try {
      await client.logout();
    } finally {
      teardownLive();
      await renderLogin();
    }
  });
}

async function loadDashboardData(): Promise<void> {
  const [ov, th, sa, wf] = await Promise.all([
    client.getOverview(),
    client.listThreads({ limit: 10 }),
    client.listSubagents(),
    client.listWorkflows(),
  ]);
  overview = ov;
  threads = th.threads;
  subagents = sa.runs;
  workflows = wf.runs;
  renderDashboard();
}

function startLive(): void {
  teardownLive();
  unsubscribes.push(
    ws.onStatus((status) => {
      wsStatus = status;
      renderDashboard();
    }),
    ws.onReconnect(() => {
      void loadDashboardData();
    }),
    ws.subscribe(wsTopics.overview, (ev: WSEvent) => {
      lastEvent = `${ev.topic} @ ${new Date(ev.ts).toISOString()}`;
      void loadDashboardData();
    }),
    ws.subscribe(wsTopics.threads, (ev: WSEvent) => {
      lastEvent = `${ev.topic} @ ${new Date(ev.ts).toISOString()}`;
      void loadDashboardData();
    }),
  );
  ws.start();
}

async function renderLogin(notice = ""): Promise<void> {
  const config = await client.getAuthConfig();
  root!.innerHTML = `
    <section>
      <h1>Sign in to ${escapeHtml(config.rpName)}</h1>
      ${notice ? `<p>${escapeHtml(notice)}</p>` : ""}
      <label>
        Device name
        <input id="device-name" type="text" value="Custom UI" />
      </label>
      <button id="token-login-btn" type="button">Request CLI Approval Token</button>
      <pre id="challenge-out"></pre>
    </section>
  `;

  document.getElementById("token-login-btn")?.addEventListener("click", async () => {
    const out = document.getElementById("challenge-out");
    const input = document.getElementById("device-name") as HTMLInputElement | null;
    try {
      const challenge = await client.createTokenChallenge(input?.value.trim() || "Custom UI");
      if (out) {
        out.textContent = `Approve in CLI:\nbearbotd ui approve ${challenge.token ?? challenge.id}\nWaiting for approval...`;
      }
      const result = await client.waitChallenge(challenge.id);
      if (result.authenticated) {
        await loadDashboardData();
        startLive();
      } else if (out) {
        out.textContent = `Challenge status: ${result.status}`;
      }
    } catch (err) {
      if (out) {
        out.textContent = err instanceof ApiError ? `HTTP ${err.status}: ${err.message}` : String(err);
      }
    }
  });
}

async function boot(): Promise<void> {
  try {
    const me = await client.getAuthMe();
    if (!me.authenticated) {
      await renderLogin();
      return;
    }
    await loadDashboardData();
    startLive();
  } catch (err) {
    root!.textContent = err instanceof ApiError ? `HTTP ${err.status}: ${err.message}` : String(err);
  }
}

void boot();
