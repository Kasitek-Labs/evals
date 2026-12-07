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

  it("redacts configured environment values anywhere in a value", () => {
    const value = redactValue(
      { message: "provider key is super-secret-value" },
      { env: { PROVIDER_API_KEY: "super-secret-value" } },
    );
    expect(JSON.stringify(value)).not.toContain("super-secret-value");
    expect(JSON.stringify(value)).toContain("[REDACTED]");
  });
});
