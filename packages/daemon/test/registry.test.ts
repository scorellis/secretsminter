/**
 * Story 0026 — one registry of provider and store ids. Every surface that lists ids derives from the
 * core registry; this test fails if any surface drifts.
 */

import {
  allowlistMatch,
  parseManifest,
  PROVIDER_IDS,
  STORE_IDS,
  whitelistSerialize,
  type Manifest,
} from "@secretsminter/core";
import { MCP_PROVIDER_IDS, MCP_STORE_IDS } from "@secretsminter/mcp";
import { describe, expect, it } from "vitest";
import { buildBroker, PROVIDER_FACTORIES, type DaemonIo } from "../src/build.js";
import { parseAllowArgs } from "../src/init.js";

const io = (env: Record<string, string | undefined>, platform: string): DaemonIo => ({ readText: () => null, env, platform });

describe("provider/store id registry", () => {
  it("every provider id has a daemon factory, an MCP schema entry and passes the result whitelist", () => {
    expect(Object.keys(PROVIDER_FACTORIES).sort()).toEqual([...PROVIDER_IDS].sort());
    expect([...MCP_PROVIDER_IDS].sort()).toEqual([...PROVIDER_IDS].sort());
    for (const id of PROVIDER_IDS) {
      expect(whitelistSerialize({ ok: true, provider: id, action: "mint" }).provider).toBe(id);
    }
    expect(whitelistSerialize({ provider: "evil" }).provider).toBeNull();
  });

  it("every store id appears in the MCP schema and the manifest validator", () => {
    expect([...MCP_STORE_IDS].sort()).toEqual([...STORE_IDS].sort());
    expect(STORE_IDS).toContain("keychain");
    for (const store of STORE_IDS) expect(() => parseManifest(JSON.stringify({ version: 1, allow: [{ store }] }))).not.toThrow();
  });

  it("registers cloudflare-access from its env and the keychain store only on macOS", () => {
    const env = {
      SECRETSMINTER_CF_ACCOUNT_ID: "acct",
      SECRETSMINTER_CF_ACCESS_API_TOKEN: "bootstrap",
      SECRETSMINTER_CF_ACCESS_VERIFY_URL: "https://pasadodocs.com/updates/latest.json",
    };
    const mac = buildBroker({ rotationIntervalMs: 60_000 }, io(env, "darwin"));
    expect(mac.providers).toContain("cloudflare-access");
    expect(mac.stores).toContain("keychain");
    const linux = buildBroker({ rotationIntervalMs: 60_000 }, io({}, "linux"));
    expect(linux.providers).not.toContain("cloudflare-access");
    expect(linux.stores).not.toContain("keychain");
  });
});

describe("keychain allow-list entries (story 0028)", () => {
  const manifest: Manifest = parseManifest(
    JSON.stringify({
      version: 1,
      allow: [
        { store: "keychain", service: "pasado-updater-cf-access", namePattern: "client-id" },
        { store: "keychain", service: "pasado-updater-cf-access", namePattern: "client-secret" },
      ],
    }),
  );
  const t = { store: "keychain" as const, service: "pasado-updater-cf-access", name: "client-secret", companionName: "client-id" };

  it("matches only the named service and BOTH named accounts", () => {
    expect(allowlistMatch(t, manifest)).toBe(true);
    expect(allowlistMatch({ ...t, service: "other" }, manifest)).toBe(false);
    expect(allowlistMatch({ ...t, companionName: "unlisted" }, manifest)).toBe(false);
    const { service: _s, ...noService } = t;
    expect(allowlistMatch(noService, manifest)).toBe(false); // an omitted service is not a wildcard
  });

  it("an entry with no service does not match a target that has one", () => {
    const m: Manifest = { version: 1, allow: [{ store: "keychain", namePattern: "*" }] };
    expect(allowlistMatch(t, m)).toBe(false);
  });

  it("the allow CLI carries --service into the manifest entry", () => {
    const { args } = parseAllowArgs(["--store", "keychain", "--service", "pasado-updater-cf-access", "--name", "client-id"]);
    expect(args).toEqual({ store: "keychain", service: "pasado-updater-cf-access", namePattern: "client-id" });
  });

  it("rejects a non-string service in the manifest", () => {
    expect(() => parseManifest(JSON.stringify({ version: 1, allow: [{ store: "keychain", service: 7 }] }))).toThrow(/service/);
  });
});
