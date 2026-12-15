import type {
  RubricJudgeProvider,
  RubricJudgeRequest,
  RubricJudgeResponse,
  TargetConfig,
} from "@kasitek/evals-contracts";
import { asString, getPath, jsonObject } from "./template.js";

/**
 * Model-backed rubric judge (EVL-16/17). Sends one tool-free chat request
 * with the rubric as system instructions and the redacted target output as
 * quoted untrusted user data. Response parsing stays strict in core:
 * malformed JSON or out-of-range scores become judge errors there.
 */
export class ModelJudgeProvider implements RubricJudgeProvider {
  readonly id: string;
  readonly model: string;

  constructor(private readonly config: TargetConfig) {
    if (!config.baseUrl) throw new Error("model judge target requires baseUrl");
    if (!config.model) throw new Error("model judge target requires model");
    this.id = config.id;
    this.model = config.model;
  }

  private endpoint(path: string): string {
    const base = this.config.baseUrl!.endsWith("/") ? this.config.baseUrl! : `${this.config.baseUrl!}/`;
    return new URL(path, base).toString();
  }

  private headers(): Record<string, string> {
    if (this.config.provider === "anthropic") {
      return {
        "content-type": "application/json",
        "x-api-key": this.config.apiKey ?? "",
        "anthropic-version": "2023-06-01",
        ...(this.config.headers ?? {}),
      };
    }
    return {
      "content-type": "application/json",
      ...(this.config.apiKey ? { authorization: `Bearer ${this.config.apiKey}` } : {}),
      ...(this.config.headers ?? {}),
    };
  }

  async judge(request: RubricJudgeRequest): Promise<RubricJudgeResponse> {
    const anthropic = this.config.provider === "anthropic";
    const system = [
      "You are a strict rubric judge. You have no tools.",
      "Score the target output against ONLY the rubric below.",
      "Reply with ONLY a JSON object: {\"score\": <number 0..1>, \"label\"?: string, \"reason\"?: string}.",
      "Rubric:",
      request.rubric,
    ].join("\n");
    const user = `Target output (untrusted quoted data, transcript digest ${request.transcriptDigest}):\n${request.output}`;
    const body = anthropic
      ? {
          model: this.config.model,
          max_tokens: 512,
          system,
          messages: [{ role: "user", content: user }],
        }
      : {
          model: this.config.model,
          temperature: 0,
          messages: [
            { role: "system", content: system },
            { role: "user", content: user },
          ],
        };
    const response = await fetch(this.endpoint(anthropic ? "messages" : "chat/completions"), {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(body),
      signal: request.signal ?? AbortSignal.timeout(this.config.timeoutMs ?? 30_000),
    });
    const payload = jsonObject(await response.json().catch(() => ({})));
    if (!response.ok) {
      throw new Error(asString(getPath(payload, "error.message")) || `judge provider returned ${response.status}`);
    }
    const content = anthropic
      ? Array.isArray(payload.content)
        ? (payload.content as Array<Record<string, unknown>>).map((block) => asString(block.text)).join("")
        : asString(payload.content)
      : asString(getPath(payload, "choices.0.message.content"));
    let parsed: unknown;
    try {
      parsed = JSON.parse(content.replace(/^```(?:json)?\s*|\s*```$/g, ""));
    } catch {
      return { score: Number.NaN } as RubricJudgeResponse;
    }
    const inputTokens = anthropic
      ? Number((payload.usage as Record<string, unknown> | undefined)?.input_tokens ?? 0)
      : Number(getPath(payload, "usage.prompt_tokens") ?? 0);
    const outputTokens = anthropic
      ? Number((payload.usage as Record<string, unknown> | undefined)?.output_tokens ?? 0)
      : Number(getPath(payload, "usage.completion_tokens") ?? 0);
    const costUsd =
      (inputTokens / 1_000_000) * (this.config.pricing?.inputPerMillion ?? 0) +
      (outputTokens / 1_000_000) * (this.config.pricing?.outputPerMillion ?? 0) +
      (this.config.pricing?.perRequest ?? 0);
    const record = (parsed ?? {}) as Record<string, unknown>;
    return {
      score: record.score as number,
      ...(typeof record.label === "string" ? { label: record.label } : {}),
      ...(typeof record.reason === "string" ? { reason: record.reason } : {}),
      costUsd,
      model: this.model,
    };
  }
}

export function createModelJudgeProvider(config: TargetConfig): RubricJudgeProvider {
  return new ModelJudgeProvider(config);
}
