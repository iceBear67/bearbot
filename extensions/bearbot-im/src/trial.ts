
export const TRIAL_ERROR = "试运行中不能调用";

export class TrialError extends Error {
  constructor(method: string) {
    super(`${TRIAL_ERROR}（${method}）`);
  }
}

export function assertNotTrial(trial: boolean, method: string): void {
  if (trial) throw new TrialError(method);
}

export function parseTrialFlag(value: string | undefined): boolean {
  if (value === undefined || value === "") return false;
  if (value === "1") return true;
  throw new Error(`BEARBOT_TRIAL 只能是 1 或者不设置，当前为 ${value}`);
}
