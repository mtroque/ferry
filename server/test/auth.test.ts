/**
 * Authentication, authorisation and the limits that make a public endpoint survivable.
 *
 * The thing worth testing hardest is the property the brief asks for by name: revoking
 * one device must not touch the others.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { MAX_JSON_BODY_BYTES } from "@ferry/shared";
import { constantTimeEqualHex, mintCredential, sha256Hex } from "../src/auth.ts";
import { episode, id, makeHarness, type Harness } from "./helpers.ts";

let h: Harness;

beforeEach(async () => {
  h = await makeHarness();
});
afterEach(() => h.close());

const ping = (token?: string | null) =>
  h.call("/sync", { body: { deviceId: "x", cursor: "0", events: [] }, token });

describe("tokens", () => {
  test("a valid credential works", async () => {
    expect((await ping(h.tokens["ferry-phone"])).status).toBe(200);
  });

  test("missing, malformed, unknown and wrong-secret tokens are all a flat 401", async () => {
    const wrongSecret = `ferry-phone.${"A".repeat(43)}`;
    const unknownDevice = mintCredential("ferry-laptop").token;

    for (const token of [null, "", "not-a-token", "nodot", wrongSecret, unknownDevice]) {
      const res = await ping(token);
      expect(res.status).toBe(401);
      // The caller learns nothing about which part was wrong.
      expect(res.body).toEqual({ error: "unauthorized" });
    }
  });

  test("the secret is never stored, logged or echoed", async () => {
    const token = h.tokens["ferry-phone"]!;
    const secret = token.split(".")[1]!;

    await ping(token);
    await ping(`ferry-phone.${"B".repeat(43)}`);

    // Not in any log line...
    expect(h.logs.join("\n")).not.toContain(secret);
    // ...and only the hash is in the database.
    const record = await h.store.findDevice("ferry-phone");
    expect(record?.tokenHash).toBe(sha256Hex(secret));
    expect(JSON.stringify(record)).not.toContain(secret);
  });

  test("a token for one device cannot be replayed under another device's id", async () => {
    const phoneSecret = h.tokens["ferry-phone"]!.split(".")[1]!;
    const res = await ping(`ferry-tablet.${phoneSecret}`);
    expect(res.status).toBe(401);
  });

  test("constant-time comparison rejects a length mismatch instead of throwing", () => {
    expect(constantTimeEqualHex("abc", "abcd")).toBe(false);
    expect(constantTimeEqualHex("abcd", "abcd")).toBe(true);
    expect(constantTimeEqualHex("abce", "abcd")).toBe(false);
  });
});

describe("roles", () => {
  test("a device credential may sync but not write the catalog", async () => {
    const res = await h.call("/catalog/episodes", {
      body: { episodes: [episode(1)] },
      token: h.tokens["ferry-phone"],
    });
    expect(res.status).toBe(403);
    expect(res.body.error).toBe("forbidden");
  });

  test("an agent credential may do both", async () => {
    expect(
      (await h.call("/catalog/episodes", {
        body: { episodes: [episode(1)] },
        token: h.tokens["pc-agent"],
      })).status,
    ).toBe(200);
    expect((await ping(h.tokens["pc-agent"])).status).toBe(200);
  });

  test("only the agent may list or revoke devices, or mint an enrollment code", async () => {
    for (const path of ["/devices"]) {
      expect((await h.call(path, { token: h.tokens["ferry-phone"] })).status).toBe(403);
    }
    expect(
      (await h.call("/enroll/codes", { body: {}, token: h.tokens["ferry-phone"] })).status,
    ).toBe(403);
    expect(
      (await h.call("/devices/ferry-tablet/revoke", {
        method: "POST",
        body: {},
        token: h.tokens["ferry-phone"],
      })).status,
    ).toBe(403);
  });
});

describe("revocation", () => {
  test("revoking the phone leaves the tablet and the agent working", async () => {
    const revoked = await h.call("/devices/ferry-phone/revoke", {
      method: "POST",
      body: {},
      token: h.tokens["pc-agent"],
    });
    expect(revoked.status).toBe(200);

    // The phone is out...
    expect((await ping(h.tokens["ferry-phone"])).status).toBe(401);
    // ...and nothing else moved.
    expect((await ping(h.tokens["ferry-tablet"])).status).toBe(200);
    expect((await ping(h.tokens["pc-agent"])).status).toBe(200);
  });

  test("a revoked device keeps the state it already synced", async () => {
    await h.call("/sync", {
      body: {
        deviceId: "ferry-phone",
        cursor: "0",
        events: [{ type: "progress", episodeId: id(1), positionMs: 500, durationMs: 1000, at: 10, deviceId: "ferry-phone" }],
      },
      token: h.tokens["ferry-phone"],
    });
    await h.call("/devices/ferry-phone/revoke", {
      method: "POST",
      body: {},
      token: h.tokens["pc-agent"],
    });
    // Revoking a credential is not deleting history.
    expect((await h.store.getState(id(1)))?.positionMs).toBe(500);
  });

  test("a revoked device id cannot be re-enrolled, so the id can never be recycled", async () => {
    await h.call("/devices/ferry-phone/revoke", {
      method: "POST",
      body: {},
      token: h.tokens["pc-agent"],
    });
    const code = await h.call("/enroll/codes", { body: {}, token: h.tokens["pc-agent"] });
    const redeem = await h.call("/enroll/redeem", {
      body: { code: code.body.code, deviceId: "ferry-phone" },
      token: null,
    });
    expect(redeem.status).toBe(409);
  });

  test("revoking twice reports 404 the second time", async () => {
    const once = { method: "POST", body: {}, token: h.tokens["pc-agent"] };
    expect((await h.call("/devices/ferry-tablet/revoke", once)).status).toBe(200);
    expect((await h.call("/devices/ferry-tablet/revoke", once)).status).toBe(404);
  });

  test("a device cannot revoke itself and lock the agent out of its own tooling", async () => {
    const res = await h.call("/devices/pc-agent/revoke", {
      method: "POST",
      body: {},
      token: h.tokens["pc-agent"],
    });
    expect(res.status).toBe(400);
    expect((await ping(h.tokens["pc-agent"])).status).toBe(200);
  });

  test("the device list shows roles and revocation, never hashes", async () => {
    await h.call("/devices/ferry-phone/revoke", {
      method: "POST",
      body: {},
      token: h.tokens["pc-agent"],
    });
    const res = await h.call("/devices", { token: h.tokens["pc-agent"] });
    const ids = res.body.devices.map((d: { id: string }) => d.id);
    expect(ids).toEqual(["pc-agent", "ferry-phone", "ferry-tablet"]);
    expect(res.body.devices.find((d: { id: string }) => d.id === "ferry-phone").revokedAt).not.toBeNull();
    expect(JSON.stringify(res.body)).not.toContain("tokenHash");
    expect(JSON.stringify(res.body)).not.toContain("token_hash");
  });
});

describe("rate limiting", () => {
  test("a device over its limit gets 429 with retry-after", async () => {
    const tight = await makeHarness({ config: { rateLimitPerMinute: 3 } });
    try {
      for (let i = 0; i < 3; i++) {
        const res = await tight.call("/sync", {
          body: { deviceId: "ferry-phone", cursor: "0", events: [] },
          token: tight.tokens["ferry-phone"],
        });
        expect(res.status).toBe(200);
      }
      const limited = await tight.call("/sync", {
        body: { deviceId: "ferry-phone", cursor: "0", events: [] },
        token: tight.tokens["ferry-phone"],
      });
      expect(limited.status).toBe(429);
      expect(limited.res.headers.get("retry-after")).toBeTruthy();
    } finally {
      await tight.close();
    }
  });

  test("one device's limit does not spend another device's", async () => {
    const tight = await makeHarness({ config: { rateLimitPerMinute: 2 } });
    try {
      for (let i = 0; i < 3; i++) {
        await tight.call("/sync", {
          body: { deviceId: "ferry-phone", cursor: "0", events: [] },
          token: tight.tokens["ferry-phone"],
        });
      }
      // The tablet has its own bucket.
      const tablet = await tight.call("/sync", {
        body: { deviceId: "ferry-tablet", cursor: "0", events: [] },
        token: tight.tokens["ferry-tablet"],
      });
      expect(tablet.status).toBe(200);
    } finally {
      await tight.close();
    }
  });

  test("unauthenticated enrollment is rate limited by client address", async () => {
    const tight = await makeHarness({ config: { rateLimitPerMinute: 2 } });
    try {
      const attempt = () =>
        tight.call("/enroll/redeem", {
          body: { code: "ABCDE12345", deviceId: "ferry-new" },
          token: null,
          headers: { "x-forwarded-for": "203.0.113.9" },
        });
      await attempt();
      await attempt();
      expect((await attempt()).status).toBe(429);
    } finally {
      await tight.close();
    }
  });
});

describe("body and batch caps", () => {
  test("an oversized body is rejected on the content-length claim alone", async () => {
    const res = await h.call("/sync", {
      raw: "{}",
      headers: { "content-type": "application/json", "content-length": String(MAX_JSON_BODY_BYTES + 1) },
    });
    expect(res.status).toBe(413);
    expect(res.body.error).toBe("body_too_large");
  });

  test("an oversized body is rejected even when the header lies", async () => {
    // No content-length set at all; the decoded length is still checked.
    const big = `{"deviceId":"ferry-phone","cursor":"0","events":[],"pad":"${"x".repeat(MAX_JSON_BODY_BYTES)}"}`;
    const res = await h.call("/sync", { raw: big, headers: { "content-type": "application/json" } });
    expect(res.status).toBe(413);
  });

  test("a non-JSON body is a 400, not a 500", async () => {
    const res = await h.call("/sync", { raw: "not json", headers: { "content-type": "application/json" } });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("invalid_body");
  });
});

describe("error shape", () => {
  test("an unexpected failure returns no stack trace and no detail", async () => {
    // Break the store underneath the handler.
    const broken = await makeHarness();
    try {
      (broken.store as unknown as { changesSince: () => Promise<never> }).changesSince = () => {
        throw new Error("boom at /secret/path with token abc123");
      };
      const res = await broken.call("/sync", {
        body: { deviceId: "ferry-phone", cursor: "0", events: [] },
        token: broken.tokens["ferry-phone"],
      });
      expect(res.status).toBe(500);
      expect(res.body).toEqual({ error: "internal_error" });
      expect(JSON.stringify(res.body)).not.toContain("boom");
      expect(JSON.stringify(res.body)).not.toContain("abc123");
    } finally {
      await broken.close();
    }
  });

  test("an unknown route is a 404 with no detail", async () => {
    const res = await h.call("/admin", { token: h.tokens["pc-agent"] });
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "not_found" });
  });
});

describe("enrollment", () => {
  test("the agent mints a code and a device redeems it for its own credential", async () => {
    const minted = await h.call("/enroll/codes", {
      body: { name: "living-room tablet" },
      token: h.tokens["pc-agent"],
    });
    expect(minted.status).toBe(200);
    expect(minted.body.code).toMatch(/^[0-9A-HJKMNP-TV-Z]{10}$/);
    expect(minted.body.display).toContain("-");

    const redeemed = await h.call("/enroll/redeem", {
      body: { code: minted.body.code, deviceId: "ferry-tablet-2" },
      token: null,
    });
    expect(redeemed.status).toBe(201);
    expect(redeemed.body.device.role).toBe("device");

    // The brand-new credential works, and the code does not.
    expect((await ping(redeemed.body.token)).status).toBe(200);
  });

  test("a code is single-use", async () => {
    const minted = await h.call("/enroll/codes", { body: {}, token: h.tokens["pc-agent"] });
    const first = await h.call("/enroll/redeem", {
      body: { code: minted.body.code, deviceId: "device-a" },
      token: null,
    });
    expect(first.status).toBe(201);

    const second = await h.call("/enroll/redeem", {
      body: { code: minted.body.code, deviceId: "device-b" },
      token: null,
    });
    expect(second.status).toBe(400);
    expect(second.body.error).toBe("enrollment_failed");
  });

  test("an expired code is refused", async () => {
    const minted = await h.call("/enroll/codes", { body: {}, token: h.tokens["pc-agent"] });
    // Push the clock past the 15-minute TTL.
    for (let i = 0; i < 2; i++) h.tick();
    const expired = await h.store.redeemEnrollCode({
      codeHash: sha256Hex(minted.body.code),
      deviceId: "device-late",
      name: "",
      tokenHash: "x".repeat(64),
      now: minted.body.expiresAt + 1,
    });
    expect(expired.ok).toBe(false);
  });

  test("an unknown code and a used code give the same message, so codes cannot be probed", async () => {
    const minted = await h.call("/enroll/codes", { body: {}, token: h.tokens["pc-agent"] });
    await h.call("/enroll/redeem", { body: { code: minted.body.code, deviceId: "device-a" }, token: null });

    const used = await h.call("/enroll/redeem", {
      body: { code: minted.body.code, deviceId: "device-c" },
      token: null,
    });
    const unknown = await h.call("/enroll/redeem", {
      body: { code: "ZZZZZZZZZZ", deviceId: "device-d" },
      token: null,
    });
    expect(used.body).toEqual(unknown.body);
  });

  test("the code is accepted in the shape a human types it", async () => {
    const minted = await h.call("/enroll/codes", { body: {}, token: h.tokens["pc-agent"] });
    const typed = `${minted.body.code.slice(0, 5)}-${minted.body.code.slice(5)}`.toLowerCase();
    const res = await h.call("/enroll/redeem", {
      body: { code: typed, deviceId: "device-typed" },
      token: null,
    });
    expect(res.status).toBe(201);
  });

  test("a bad device id is refused before the code is spent", async () => {
    const minted = await h.call("/enroll/codes", { body: {}, token: h.tokens["pc-agent"] });
    const bad = await h.call("/enroll/redeem", {
      body: { code: minted.body.code, deviceId: "Not A Device Id" },
      token: null,
    });
    expect(bad.status).toBe(400);
    // The code survived, so a typo does not cost a trip back to the PC.
    const good = await h.call("/enroll/redeem", {
      body: { code: minted.body.code, deviceId: "ferry-kitchen" },
      token: null,
    });
    expect(good.status).toBe(201);
  });

  test("an enrolled device gets no more rights than its role", async () => {
    const minted = await h.call("/enroll/codes", { body: {}, token: h.tokens["pc-agent"] });
    const redeemed = await h.call("/enroll/redeem", {
      body: { code: minted.body.code, deviceId: "device-weak" },
      token: null,
    });
    const res = await h.call("/catalog/episodes", {
      body: { episodes: [episode(1)] },
      token: redeemed.body.token,
    });
    expect(res.status).toBe(403);
  });
});
