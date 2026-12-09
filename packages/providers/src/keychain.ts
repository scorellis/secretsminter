/**
 * macOS Keychain store (story 0028).
 *
 * Writes a minted secret as a generic-password item in the login keychain: service = `target.service`,
 * account = `target.name` (and, for a two-value credential, account = `target.companionName` for the
 * second value). Value-blind and out of the process list:
 *
 *   - The value NEVER appears in an argument vector. The obvious `security add-generic-password -w
 *     <value>` exposes it to every process that can list processes. Instead the store runs
 *     `/usr/bin/security -i` (interactive mode, argv = just `-i`) and writes the add command to its
 *     STANDARD INPUT. Spike 2026-12-02 (macOS 26 / Darwin 25.5): `-U` updates an existing item in
 *     place, a failed command makes `security -i` exit non-zero, and an absent item reads as exit 44.
 *   - `security -i` tokenises its input with double quotes and echoes fragments of a malformed command
 *     to stderr. So a value must match a conservative character set (no quote, backslash, whitespace
 *     or control character) or the store refuses it, and stderr is never captured at all.
 *   - Read-back (for verify and rollback) uses `find-generic-password -w`, whose argv holds only the
 *     service and account; the value arrives on a stdout pipe into this process and is wrapped at once.
 *
 * Overwrite, never delete-first: a rotation updates the item in place, so a failed write leaves the
 * earlier value. For a pair, the previous values are snapshotted first and restored if either write or
 * the read-back fails — both values or neither (and "neither" means "the previous pair").
 *
 * Access control: an item created this way trusts `/usr/bin/security`, so a consumer that reads it
 * with `security find-generic-password -w` gets it without a prompt; another app triggers the normal
 * keychain prompt. The store never widens the item's access list.
 */

import { spawn } from "node:child_process";
import { SecretValue, type MintedSecret, type PlaceTarget, type Store } from "@secretsminter/core";

/** Result of one `security` run. stdout is wrapped (it can carry a value); stderr is never captured. */
export interface KeychainRunResult {
  readonly code: number;
  readonly stdout: SecretValue;
}

/** Runs `/usr/bin/security` with `args`, writing `stdin` (if any) to its standard input. */
export type KeychainRunner = (args: readonly string[], stdin: SecretValue | null) => Promise<KeychainRunResult>;

export const defaultKeychainRunner: KeychainRunner = (args, stdin) =>
  new Promise((resolve, reject) => {
    const child = spawn("/usr/bin/security", [...args], { stdio: ["pipe", "pipe", "ignore"] });
    const chunks: Buffer[] = [];
    child.stdout.on("data", (c: Buffer) => chunks.push(c));
    child.on("error", () => reject(new Error("keychain: could not start /usr/bin/security")));
    child.on("close", (code) => resolve({ code: code ?? 1, stdout: new SecretValue(Buffer.concat(chunks).toString("utf8")) }));
    if (stdin !== null) child.stdin.end(stdin.expose());
    else child.stdin.end();
  });

/** Service/account names travel in argv and stdin, so they get a strict charset too. */
const SAFE_NAME = /^[A-Za-z0-9._-]{1,128}$/;
/** Values the `security -i` tokeniser carries verbatim inside double quotes (spike-verified). */
const SAFE_VALUE = /^[A-Za-z0-9._~+=/:-]{1,4096}$/;

/** The keychain service that holds secretsminter's own bootstrap credentials (story 0029). */
export const BOOTSTRAP_KEYCHAIN_SERVICE = "secretsminter-bootstrap";

/** `security` exit code for "the specified item could not be found in the keychain". */
const NOT_FOUND = 44;

export class KeychainError extends Error {
  constructor(reason: string) {
    super(`keychain: ${reason}`);
    this.name = "KeychainError";
  }
}

export interface KeychainStoreConfig {
  readonly runner?: KeychainRunner;
  /** Defaults to `process.platform`; the store refuses to exist anywhere but macOS. */
  readonly platform?: string;
}

export class KeychainStore implements Store {
  readonly id = "keychain" as const;
  readonly #run: KeychainRunner;

  constructor(cfg: KeychainStoreConfig = {}) {
    if ((cfg.platform ?? process.platform) !== "darwin") {
      throw new KeychainError("the keychain store is available only on macOS");
    }
    this.#run = cfg.runner ?? defaultKeychainRunner;
  }

  /** The item's value, or `null` when no such item exists — absent is never an empty string. */
  async read(service: string, account: string): Promise<SecretValue | null> {
    checkName(service);
    checkName(account);
    const r = await this.#run(["find-generic-password", "-s", service, "-a", account, "-w"], null);
    if (r.code === NOT_FOUND) return null;
    if (r.code !== 0) throw new KeychainError(`read failed (exit ${r.code}); is the login keychain unlocked?`);
    return new SecretValue(r.stdout.expose().replace(/\n$/, ""));
  }

  /**
   * Write one item directly, outside the broker. Used only for secretsminter's OWN bootstrap
   * credentials (story 0029, service {@link BOOTSTRAP_KEYCHAIN_SERVICE}), which no allow-list governs
   * because no agent can ask for them. Same stdin route, same value charset.
   */
  async write(service: string, account: string, value: SecretValue): Promise<void> {
    checkName(service);
    checkName(account);
    await this.#write(service, account, value);
  }

  /** Delete one item. True when it is gone (deleted now, or already absent). */
  async remove(service: string, account: string): Promise<boolean> {
    checkName(service);
    checkName(account);
    return this.#remove(service, account);
  }

  async #write(service: string, account: string, value: SecretValue): Promise<void> {
    if (!SAFE_VALUE.test(value.expose())) {
      throw new KeychainError("value has characters the stdin route cannot carry safely; refused");
    }
    const command = new SecretValue(
      `add-generic-password -U -s "${service}" -a "${account}" -w "${value.expose()}"\n`,
    );
    const r = await this.#run(["-i"], command);
    if (r.code !== 0) throw new KeychainError(`write failed (exit ${r.code}); is the login keychain unlocked?`);
  }

  async #remove(service: string, account: string): Promise<boolean> {
    const r = await this.#run(["delete-generic-password", "-s", service, "-a", account], null);
    return r.code === 0 || r.code === NOT_FOUND;
  }

  async place(target: PlaceTarget, secret: MintedSecret): Promise<void> {
    const service = target.service;
    if (service === undefined) throw new KeychainError("target.service is required");
    checkName(service);
    // secretsminter's own bootstrap credentials live under a reserved service. A placement there
    // would let a minted value overwrite the broker's own authority; refuse it whatever the manifest says.
    if (service === BOOTSTRAP_KEYCHAIN_SERVICE) {
      throw new KeychainError("the bootstrap service is reserved for `secretsminter connect`; refused");
    }
    checkName(target.name);
    if ((secret.companion !== undefined) !== (target.companionName !== undefined)) {
      throw new KeychainError("credential shape does not match the destination");
    }
    const items: { account: string; value: SecretValue }[] = [];
    if (secret.companion !== undefined && target.companionName !== undefined) {
      checkName(target.companionName);
      if (target.companionName === target.name) throw new KeychainError("companion account equals account");
      items.push({ account: target.companionName, value: secret.companion });
    }
    items.push({ account: target.name, value: secret.material });

    // Snapshot what is there now, so a failure restores exactly the previous state.
    const before = new Map<string, SecretValue | null>();
    for (const it of items) before.set(it.account, await this.read(service, it.account));

    try {
      for (const it of items) {
        await this.#write(service, it.account, it.value);
        const back = await this.read(service, it.account);
        if (back === null || back.expose() !== it.value.expose()) {
          throw new KeychainError("read-back did not match what was written");
        }
      }
    } catch (err) {
      let restored = true;
      for (const it of items) {
        try {
          const prev = before.get(it.account) ?? null;
          if (prev === null) restored = (await this.#remove(service, it.account)) && restored;
          else await this.#write(service, it.account, prev);
        } catch {
          restored = false;
        }
      }
      const reason = err instanceof KeychainError ? err.message.replace(/^keychain: /, "") : "write failed";
      throw new KeychainError(`${reason}; ${restored ? "previous values restored" : "RESTORE FAILED — check the items"}`);
    }
  }
}

function checkName(n: string): void {
  if (!SAFE_NAME.test(n)) throw new KeychainError("service and account names must match [A-Za-z0-9._-]");
}
