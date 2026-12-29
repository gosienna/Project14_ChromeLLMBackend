// The MCP server that gives an agent's chat its only tools: the extension's. It listens on this
// computer only, on a random port, and answers only requests with the token of an open chat. It
// runs nothing itself: a call goes to the extension's page that owns the chat.

import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { TOOL_SERVER, type AgentTool } from "../../../src/shared/agent-protocol";

export interface ToolResult {
  text: string;
  isError: boolean;
}

export interface Served {
  tools: AgentTool[];
  call(name: string, args: Record<string, unknown>): Promise<ToolResult>;
}

/** An entry of ACP's `mcpServers`. */
export interface McpEntry {
  type: "http";
  name: string;
  url: string;
  headers: Array<{ name: string; value: string }>;
}

const MAX_BODY = 8 * 1024 * 1024;
const VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
// Tokens are looked up by hash, so a wrong one takes the same time however much of it is right.
const hash = (s: string) => createHash("sha256").update(s).digest("hex");

interface Chat extends Served {
  listed(): void;
}

export class McpServer {
  private chats = new Map<string, Chat>();
  private server: Server | null = null;
  private port: Promise<number> | null = null;

  private listen(): Promise<number> {
    this.port ??= new Promise((resolve, reject) => {
      const s = (this.server = createServer((req, res) => void this.handle(req, res).catch(() => res.destroy())));
      // A call may wait for the user for minutes.
      s.requestTimeout = 0;
      s.timeout = 0;
      s.once("error", reject);
      s.listen(0, "127.0.0.1", () => resolve((s.address() as AddressInfo).port));
    });
    return this.port;
  }

  /** Offers `chat`'s tools until `close`. `listed` resolves when the agent has asked for them. */
  async serve(chat: Served): Promise<{ entry: McpEntry; listed: Promise<void>; close(): void }> {
    const port = await this.listen();
    const token = randomBytes(32).toString("hex");
    const id = hash(token);
    let seen!: () => void;
    const listed = new Promise<void>((r) => (seen = r));
    this.chats.set(id, { ...chat, listed: seen });
    return {
      entry: { type: "http", name: TOOL_SERVER, url: `http://127.0.0.1:${port}/mcp`, headers: [{ name: "Authorization", value: `Bearer ${token}` }] },
      listed,
      close: () => void this.chats.delete(id),
    };
  }

  close() {
    this.chats.clear();
    this.server?.closeAllConnections();
    this.server?.close();
    this.server = this.port = null;
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const refuse = (code: number) => void res.writeHead(code, { connection: "close" }).end();
    const port = (this.server?.address() as AddressInfo | null)?.port;
    // A web page can't send these: no Origin is allowed, and a name that resolves here isn't this address.
    if (req.headers.origin !== undefined || req.headers.host !== `127.0.0.1:${port}`) return refuse(403);
    const token = /^Bearer ([0-9a-f]{64})$/.exec(req.headers.authorization ?? "")?.[1];
    const chat = token && this.chats.get(hash(token));
    if (!chat) return refuse(401);
    if (req.url !== "/mcp") return refuse(404);
    if (req.method !== "POST") return refuse(405);
    const parts: Buffer[] = [];
    let size = 0;
    for await (const d of req as AsyncIterable<Buffer>) {
      size += d.length;
      if (size > MAX_BODY) return refuse(413);
      parts.push(d);
    }
    let m: { id?: unknown; method?: unknown; params?: Record<string, any> };
    try {
      m = JSON.parse(Buffer.concat(parts).toString("utf8"));
    } catch {
      return refuse(400);
    }
    if (!m || typeof m !== "object" || Array.isArray(m) || typeof m.method !== "string") return refuse(400);
    if (m.id === undefined || m.id === null) return void res.writeHead(202).end();
    const answer = (body: object) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ jsonrpc: "2.0", id: m.id, ...body }));
    };
    switch (m.method) {
      case "initialize":
        return answer({ result: { protocolVersion: VERSIONS.includes(m.params?.protocolVersion) ? m.params!.protocolVersion : VERSIONS[0], capabilities: { tools: {} }, serverInfo: { name: TOOL_SERVER, version: "1" } } });
      case "ping":
        return answer({ result: {} });
      case "tools/list":
        answer({ result: { tools: chat.tools } });
        return chat.listed();
      case "tools/call": {
        const name = m.params?.name;
        const args = m.params?.arguments ?? {};
        if (typeof name !== "string" || !chat.tools.some((t) => t.name === name)) return answer({ error: { code: -32602, message: "Unknown tool" } });
        if (typeof args !== "object" || Array.isArray(args)) return answer({ error: { code: -32602, message: "arguments must be an object" } });
        const r = await chat.call(name, args);
        return answer({ result: { content: [{ type: "text", text: r.text }], isError: r.isError } });
      }
      default:
        return answer({ error: { code: -32601, message: "Method not found" } });
    }
  }
}
