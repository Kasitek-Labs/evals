import { describe, expect, it } from "vitest";
import { redactValue } from "../src/redaction.js";

describe("secret redaction", () => {
  it("redacts provider keys, bearer tokens and secret config fields", () => {
    const value = redactValue({
      headers: { Authorization: "Bearer abcdefghijklmnop" },
      apiKey: "sk-1234567890abcdef",
      nested: {
        note: "the token sk-1234567890abcdef is live",
        cookie: "session=abc",
      },
      safe: "hello",
    });
    const text = JSON.stringify(value);
    expect(text).not.toContain("sk-1234567890abcdef");
    expect(text).not.toContain("abcdefghijklmnop");
    expect(text).not.toContain("session=abc");
    expect(text).toContain("hello");
  });

  it("preserves correlation identifiers while still scanning their string values", () => {
    const value = redactValue({
      sessionId: "11111111-1111-4111-8111-111111111111",
      run_id: "22222222-2222-4222-8222-222222222222",
      traceIds: ["trace-abc"],
      externalExecution: { sessionIds: ["sess-1"], runIds: ["run-1"] },
      leakedSessionId: "sk-1234567890abcdef",
    });
    expect(value).toMatchObject({
      sessionId: "11111111-1111-4111-8111-111111111111",
      run_id: "22222222-2222-4222-8222-222222222222",
      traceIds: ["trace-abc"],
      externalExecution: { sessionIds: ["sess-1"], runIds: ["run-1"] },
    });
    expect(JSON.stringify(value)).not.toContain("sk-1234567890abcdef");
  });

  it("preserves ATIF v2 coverage state labels while scanning their values", () => {
    const value = redactValue({
      atifV2: {
        coverage: {
          trajectory: "reported",
          tokens: "reported",
          cost: "unavailable",
          secret_note: "sk-1234567890abcdef",
        },
      },
    });
    expect(value).toMatchObject({
      atifV2: {
        coverage: {
          trajectory: "reported",
          tokens: "reported",
          cost: "unavailable",
        },
      },
    });
    expect(JSON.stringify(value)).not.toContain("sk-1234567890abcdef");
  });

  it("redacts configured environment values anywhere in a value", () => {
    const value = redactValue(
      { message: "provider key is super-secret-value" },
      { env: { PROVIDER_API_KEY: "super-secret-value" } },
    );
    expect(JSON.stringify(value)).not.toContain("super-secret-value");
    expect(JSON.stringify(value)).toContain("[REDACTED]");
  });
});
