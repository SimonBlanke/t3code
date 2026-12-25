import { expect, it } from "vite-plus/test";

import { describeFailureChain } from "./failureChain.ts";

it("names every cause down to the connection error, without other fields", () => {
  const refused = Object.assign(new Error("connect failed"), { code: "ECONNREFUSED" });
  const socket = Object.assign(new AggregateError([refused]), { headers: "Bearer secret" });
  const fetchFailed = new TypeError("fetch failed", { cause: socket });
  const transport = { _tag: "HttpClientError", message: "Transport error", cause: fetchFailed };
  expect(describeFailureChain(transport)).toBe(
    "HttpClientError: Transport error ← TypeError: fetch failed ← AggregateError ← Error: connect failed (ECONNREFUSED)",
  );
});

it("follows nested reasons, stops at loops and survives anything thrown", () => {
  expect(describeFailureChain({ _tag: "Outer", reason: { _tag: "Inner", reason: "gone" } })).toBe(
    "Outer ← Inner: gone",
  );
  const first = new Error("first");
  first.cause = new Error("second", { cause: first });
  expect(describeFailureChain(first).split(" ← ")).toHaveLength(6);
  expect(describeFailureChain("text")).toBe("text");
  expect(describeFailureChain(undefined)).toBe("unknown");
  expect(describeFailureChain({})).toBe("unknown");
});
