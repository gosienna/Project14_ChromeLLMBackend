// The chat composer's token meter: what the conversation has used of the session's context, what is
// left, and the longest reply the next message can get.

import type { SessionInfo } from "../../shared/protocol";

export interface ContextUsage {
  used: number;
  quota: number;
  left: number;
  /** Longest next reply: the session's output limit, and never more than the context left. */
  maxReply: number;
}

export function contextUsage(session: Pick<SessionInfo, "inputQuota" | "maxOutputTokens">, used: number): ContextUsage {
  const quota = session.inputQuota;
  const left = Math.max(0, quota - used);
  return { used, quota, left, maxReply: Math.min(session.maxOutputTokens, left) };
}

const n = (v: number) => v.toLocaleString("en-US");

/** "Context 1,234 / 8,192 used · 6,958 left · max reply 4,096" */
export function usageText(u: ContextUsage): string {
  return `Context ${n(u.used)} / ${n(u.quota)} used · ${n(u.left)} left · max reply ${n(u.maxReply)}`;
}

/** Fill the meter; the tooltip says what each number is. */
export function showUsage(el: HTMLElement, session: SessionInfo | null, used: number | undefined) {
  if (!session || used === undefined) {
    el.textContent = "";
    el.title = "";
    return;
  }
  const u = contextUsage(session, used);
  el.textContent = usageText(u);
  el.title =
    `Used: tokens the conversation takes so far (${Math.round((u.used / u.quota) * 100)}% of the context).\n` +
    `Left: context still free for the next message and reply; older messages are dropped when it runs out.\n` +
    `Max reply: the most the next reply can write (the output limit, capped by what is left).`;
}
