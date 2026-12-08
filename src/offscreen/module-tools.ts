// Module-bank tools run for web pages. Each origin gets its own sandbox iframe (ui/tool-sandbox.html:
// opaque origin, no extension APIs), so whatever one site's tool runs leave in the sandbox's globals
// never reaches another site. A sandbox is dropped after a few idle minutes, on a timeout (which
// stops code still running) and when the site is revoked. The router already checked the site's
// grant and built the code from the bank; this only runs it.

import { Sandbox } from "../shared/sandbox";
import type { SandboxLib } from "../shared/modules";

const IDLE_MS = 2 * 60_000;

interface Entry {
  sandbox: Sandbox;
  timer?: ReturnType<typeof setTimeout>;
  running: number;
}

const sandboxes = new Map<string, Entry>();

function entry(origin: string): Entry {
  let e = sandboxes.get(origin);
  if (!e) sandboxes.set(origin, (e = { sandbox: new Sandbox(), running: 0 }));
  clearTimeout(e.timer);
  return e;
}

/** Tool runs in flight, so the host keeps the service worker awake meanwhile. */
export const moduleToolsRunning = () => [...sandboxes.values()].reduce((n, e) => n + e.running, 0);

export function disposeModuleSandbox(origin: string) {
  const e = sandboxes.get(origin);
  if (!e) return;
  clearTimeout(e.timer);
  e.sandbox.reset("The site's access was revoked");
  sandboxes.delete(origin);
}

export async function runModuleTool(op: { origin: string; name: string; libs: SandboxLib[]; code: string; args: Record<string, unknown>; timeoutMs: number }): Promise<unknown> {
  const e = entry(op.origin);
  e.running++;
  try {
    return await e.sandbox.run(op.code, op.args, {
      name: op.name,
      libs: op.libs,
      timeoutMs: op.timeoutMs,
      handle: async (method) => {
        throw new Error(`api.${method} is not available to module tools`);
      },
    });
  } catch (err) {
    // A timed-out run may still be spinning: throw the frame away.
    if (/did not finish/.test(String((err as Error)?.message))) disposeModuleSandbox(op.origin);
    throw err;
  } finally {
    e.running--;
    if (sandboxes.get(op.origin) === e && e.running === 0) e.timer = setTimeout(() => disposeModuleSandbox(op.origin), IDLE_MS);
  }
}
