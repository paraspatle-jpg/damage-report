/**
 * Client for claude-bridge (~/personal/claude-bridge): a personal Claude API in front of the
 * Claude Code CLI. One locked-down `claude -p` run per call, no tools; JSON schema supported.
 */

export class BridgeError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export type BridgeResult<T> = {
  request_id: string;
  result: string;
  output: T | null;
  model: string;
  duration_ms: number;
  replayed?: boolean;
};

export function bridgeConfigured(): boolean {
  return Boolean(process.env.CLAUDE_BRIDGE_URL && process.env.CLAUDE_BRIDGE_KEY);
}

export async function claudeComplete<T = unknown>(opts: {
  prompt: string;
  system?: string;
  jsonSchema?: Record<string, unknown>;
  model?: string;
  requestId?: string;
  timeoutMs?: number;
}): Promise<BridgeResult<T>> {
  const url = process.env.CLAUDE_BRIDGE_URL;
  const key = process.env.CLAUDE_BRIDGE_KEY;
  if (!url || !key) throw new BridgeError(0, "CLAUDE_BRIDGE_URL / CLAUDE_BRIDGE_KEY not set");

  const res = await fetch(`${url.replace(/\/$/, "")}/v1/complete`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({
      prompt: opts.prompt,
      system: opts.system,
      json_schema: opts.jsonSchema,
      model: opts.model ?? process.env.CLAUDE_BRIDGE_MODEL ?? "sonnet",
      request_id: opts.requestId,
    }),
    signal: AbortSignal.timeout(opts.timeoutMs ?? 100_000),
  }).catch((e: unknown) => {
    throw new BridgeError(0, `bridge unreachable: ${e instanceof Error ? e.message : String(e)}`);
  });
  const body = (await res.json().catch(() => ({}))) as BridgeResult<T> & { error?: string };
  if (!res.ok) throw new BridgeError(res.status, body.error ?? `bridge returned ${res.status}`);
  return body;
}
