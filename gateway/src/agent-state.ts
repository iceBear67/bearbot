import type { Repo } from "./repo.ts";
import { MAINTENANCE_STATES, type AgentWireState, type TurnInfo } from "./types.ts";

export type StateChange = { previous: AgentWireState | null; state: AgentWireState; reason: string | null };

export class AgentState {
  private current: AgentWireState | null = null;
  private currentReason: string | null = null;
  private turnInfo: TurnInfo = { active: false };
  private readonly listeners: ((change: StateChange) => void)[] = [];

  constructor(private readonly repo: Repo) {}

  get state(): AgentWireState | null {
    return this.current;
  }
  get reason(): string | null {
    return this.currentReason;
  }
  get turn(): TurnInfo {
    return this.turnInfo;
  }

  inMaintenance(): boolean {
    return this.current !== null && MAINTENANCE_STATES.has(this.current);
  }

  onChange(listener: (change: StateChange) => void): void {
    this.listeners.push(listener);
  }

  update(state: AgentWireState, reason: string | null): boolean {
    if (state === this.current && reason === this.currentReason) return false;
    const previous = this.current;
    this.current = state;
    this.currentReason = reason;
    if (!MAINTENANCE_STATES.has(state)) this.repo.clearMaintenanceNotices();
    for (const l of this.listeners) l({ previous, state, reason });
    return true;
  }

  setTurn(turn: TurnInfo): void {
    this.turnInfo = turn;
  }

  takeNotice(channelId: string): boolean {
    return this.inMaintenance() && this.repo.takeMaintenanceNotice(channelId);
  }
}
