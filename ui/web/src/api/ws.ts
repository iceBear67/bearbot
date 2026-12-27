import { useEffect, useState } from "react";
import { createWSManager, type WSEvent, type WSStatus } from "@bearbot/ui-client/ws";

export type { WSEvent, WSStatus };

export const wsManager = createWSManager();

export function useWSStatus(): WSStatus {
  const [status, setStatus] = useState<WSStatus>(wsManager.getStatus());
  useEffect(() => wsManager.onStatus(setStatus), []);
  return status;
}

export function useWSTopic(topic: string | null, handler: (ev: WSEvent) => void): void {
  useEffect(() => {
    if (!topic) return;
    return wsManager.subscribe(topic, handler);
  }, [topic, handler]);
}

export function useWSReconnect(handler: () => void): void {
  useEffect(() => wsManager.onReconnect(handler), [handler]);
}
