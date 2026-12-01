/**
 * Where real AIDs and seals come from.
 *
 * Everything else in this SDK treats an identifier as a string and a seal
 * as a sequence number, which is why the attestation builders needed no
 * changes to accept an agent-issued identity. This module is the one place
 * that knows an agent exists.
 *
 * WHY AN AGENT IS UNAVOIDABLE. A CIP-0170 ATTEST carries no signature. Its
 * authority is a seal: the controller anchors the attested digest in their
 * key event log as an interaction event, and a verifier fetches that log
 * and looks for it. A key event log is not something a browser can
 * synthesise — it needs durable key state and, to be fetchable by anyone
 * else, witnesses. signify-ts does the signing at the edge and KERIA holds
 * the encrypted key material and serves the log.
 *
 * WITNESSES ARE NOT OPTIONAL, for our purpose. An AID created with none
 * has a key event log that only its own agent holds, so a third party
 * cannot retrieve it to check a seal — and an attestation nobody else can
 * verify is the thing we are trying to stop writing. `witnesses` is
 * therefore required, and `aidFor` refuses to create an AID without any.
 *
 * NOT YET EXERCISED AGAINST A LIVE AGENT. This is written against
 * signify-ts's published types and KERIA's documented endpoints, and it
 * type-checks, but no KERIA instance has run it. Treat the first run as
 * part of standing the agent up, not as a regression.
 */

/** What the attestation builders need, and nothing more. */
export interface IdentityAgent {
  /**
   * The AID for a named identity, creating it on first use.
   *
   * Names are local labels — "merchant", "buyer:<pkh>" — not identifiers.
   * The AID it returns is the CESR qb64 string every other module takes.
   */
  aidFor(name: string): Promise<string>;

  /**
   * Anchor `digest` as a seal in the named AID's key event log.
   *
   * Returns the sequence number of the event holding it, as the hex string
   * CIP-0170's `s` field wants. Call this BEFORE submitting the Cardano
   * transaction: the seal has to exist for the attestation to point at.
   */
  anchorSeal(name: string, digest: string): Promise<string>;

  /** The key state's current sequence number, hex. */
  sequenceOf(name: string): Promise<string>;

  /**
   * The AID's key event log.
   *
   * Exposed because verification needs it: CIP-0170's third step is to
   * find the event at the attested sequence and check its seal, and a
   * caller should be able to do that without reaching past this interface
   * into signify.
   */
  keyEventsOf(aid: string): Promise<Array<{ ked?: { t?: string; s?: string; a?: unknown } }>>;

  /**
   * Teach the agent a schema by resolving its OOBI.
   *
   * A credential names its schema by SAID, and the agent cannot issue or
   * read one whose schema it has never seen. The URL has to serve the
   * schema that hashes to that SAID — see `scripts/schema-server.mjs`.
   */
  resolveSchema(oobiUrl: string): Promise<void>;

  /**
   * The credential registry for a named identity, creating it on first
   * use, and returning its SAID.
   *
   * A registry is the transaction event log a credential's issuance and
   * revocation are written to. Without one there is nothing to revoke
   * against, so a credential could never be withdrawn.
   */
  registryFor(name: string, registryName?: string): Promise<string>;

  /**
   * Issue a credential, returning its SAID.
   *
   * `holder` is the AID the credential is ABOUT, which need not be the
   * issuer — that is the whole point of a chain.
   */
  issueCredential(
    issuerName: string,
    args: {
      registry: string;
      schema: string;
      holder: string;
      attributes: Record<string, unknown>;
    },
  ): Promise<string>;

  /**
   * A credential and everything backing it, as a CESR byte-stream.
   *
   * This is what an AUTH_BEGIN publishes: the credential, its issuer's key
   * event log and the registry events, so a verifier can check the chain
   * without asking us for anything.
   */
  credentialChain(said: string): Promise<string>;
}

export interface SignifyAgentConfig {
  /** KERIA agent URL, e.g. http://127.0.0.1:3901 */
  url: string;
  /** KERIA boot URL, e.g. http://127.0.0.1:3903 */
  bootUrl: string;
  /**
   * The passcode that derives this client's keys.
   *
   * 21 characters. It is the whole of the client's authority — losing it
   * loses every AID it manages, and leaking it hands them over. It belongs
   * in a secret store, never in a repository or a browser.
   */
  bran: string;
  /**
   * Witness AIDs for identifiers created here.
   *
   * Required: see the note at the top. Without witnesses the key event log
   * is unreachable by anyone but this agent, and the attestations are
   * unverifiable for a different reason than before.
   */
  witnesses: string[];
  /**
   * OOBI URLs for those witnesses, resolved before any AID is created.
   *
   * A KERIA agent refuses to incept against a witness it has never heard
   * of — `400 unknown witness` — and it only knows the ones an operator
   * seeded into its own config. Relying on that is fragile: the agent and
   * the client are configured by different people at different times.
   * Resolving them from here makes the client responsible for the
   * witnesses it names.
   *
   * Optional, for the case where the agent already knows them.
   */
  witnessOobis?: string[];
  /** Witness threshold. Defaults to a majority. */
  toad?: number;
  /**
   * Create identifiers with no witnesses.
   *
   * An explicit, named escape hatch for local development, because the
   * alternative is worse: without it the only way to exercise the agent
   * locally is to bypass it, and then the code that was tested is not the
   * code that ships.
   *
   * What it costs is reachability. A witnessless AID's key event log is
   * held only by its own agent, so a third party cannot fetch it to check
   * a seal — the attestation is correct and unverifiable by anyone else.
   * Never set this in a deployment that expects its attestations to count.
   */
  allowNoWitnesses?: boolean;
}

/** How long to wait for a KERIA long-running operation to settle. */
const OP_TIMEOUT_MS = 60_000;
const OP_POLL_MS = 1_000;

/**
 * An agent backed by signify-ts and KERIA.
 *
 * `signify-ts` is an optional dependency: the SDK is useful without an
 * agent — it reads attestations, computes scores and runs the whole escrow
 * — so consumers who never publish one should not have to install it.
 */
export async function signifyAgent(
  cfg: SignifyAgentConfig,
): Promise<IdentityAgent> {
  if (!cfg.witnesses.length && !cfg.allowNoWitnesses)
    throw new Error(
      "signifyAgent needs at least one witness: an AID with no witnesses has " +
        "a key event log no verifier can fetch, so its attestations cannot be " +
        "checked. Pass allowNoWitnesses for local development only.",
    );
  if (cfg.bran.length !== 21)
    throw new Error(`bran must be 21 characters, got ${cfg.bran.length}`);

  let signify: typeof import("signify-ts");
  try {
    signify = await import("signify-ts");
  } catch {
    throw new Error(
      "signify-ts is not installed. It is an optional dependency, needed only " +
        "to publish attestations: `pnpm add signify-ts`",
    );
  }

  await signify.ready();
  const client = new signify.SignifyClient(
    cfg.url,
    cfg.bran,
    signify.Tier.low,
    cfg.bootUrl,
  );

  // An agent that has never been booted has no state to connect to, and
  // one that has must not be booted again. Connecting first and booting on
  // failure is the order that works for both.
  try {
    await client.connect();
  } catch {
    await client.boot();
    await client.connect();
  }

  /**
   * Teach the agent about the witnesses we are about to name.
   *
   * Idempotent on KERIA's side: resolving an OOBI it already holds
   * succeeds, so this runs on every start rather than being tracked.
   */
  const resolveWitnesses = async (): Promise<void> => {
    for (const oobi of cfg.witnessOobis ?? []) {
      const op = await client.oobis().resolve(oobi);
      await settleOp(op.name);
    }
  };

  /** Wait for a KERIA long-running operation, then clear it. */
  const settleOp = async (name: string): Promise<void> => {
    const started = Date.now();
    while (Date.now() - started < OP_TIMEOUT_MS) {
      const op = await client.operations().get(name);
      if (op.done) {
        // KERIA keeps completed operations until asked to forget them.
        await client.operations().delete(name);
        return;
      }
      await new Promise((r) => setTimeout(r, OP_POLL_MS));
    }
    throw new Error(`KERIA operation ${name} did not complete in ${OP_TIMEOUT_MS}ms`);
  };

  const habOf = async (name: string) => {
    try {
      return await client.identifiers().get(name);
    } catch {
      return null;
    }
  };

  await resolveWitnesses();

  const sequenceOf = async (name: string): Promise<string> => {
    const hab = await habOf(name);
    const sequence = hab?.state?.s;
    if (typeof sequence !== "string")
      throw new Error(`no key state for ${name}`);
    // KERI already reports this as a hex string, which is what CIP-0170's
    // `s` field asks for — no conversion needed.
    return sequence;
  };

  return {
    sequenceOf,

    async keyEventsOf(aid: string) {
      return (await client.keyEvents().get(aid)) as Array<{
        ked?: { t?: string; s?: string; a?: unknown };
      }>;
    },

    async aidFor(name: string): Promise<string> {
      const existing = await habOf(name);
      if (existing?.prefix) return existing.prefix;

      const result = await client.identifiers().create(name, {
        // Transferable, because an identity that cannot rotate its keys is
        // an identity that ends when a key is lost.
        transferable: true,
        wits: cfg.witnesses,
        toad: cfg.witnesses.length
          ? (cfg.toad ?? Math.floor(cfg.witnesses.length / 2) + 1)
          : 0,
      });
      const op = await result.op();
      // With no witnesses there is nothing to receipt, so the inception
      // completes inline and there is no operation to wait on.
      if (!op.done) await settleOp(op.name);

      // The agent assigns the prefix; read it back rather than deriving it.
      const created = await habOf(name);
      if (!created?.prefix)
        throw new Error(`KERIA created ${name} but returned no prefix`);
      return created.prefix;
    },

    async resolveSchema(oobiUrl: string): Promise<void> {
      const op = await client.oobis().resolve(oobiUrl);
      // Resolving a schema the agent already holds succeeds, so this is
      // safe to call on every run rather than tracked.
      await settleOp(op.name);
    },

    async registryFor(name: string, registryName = `${name}-registry`): Promise<string> {
      const existing = await client.registries().list(name);
      const found = existing.find((r) => r.name === registryName);
      if (found?.regk) return found.regk;

      const result = await client.registries().create({ name, registryName });
      await settleOp((await result.op()).name);

      const after = await client.registries().list(name);
      const made = after.find((r) => r.name === registryName);
      if (!made?.regk)
        throw new Error(`KERIA created registry ${registryName} but returned no regk`);
      return made.regk;
    },

    async issueCredential(
      issuerName: string,
      args: {
        registry: string;
        schema: string;
        holder: string;
        attributes: Record<string, unknown>;
      },
    ): Promise<string> {
      const result = await client.credentials().issue(issuerName, {
        ri: args.registry,
        s: args.schema,
        a: { i: args.holder, ...args.attributes },
      });
      await settleOp(result.op.name);
      // Serder exposes the self-addressing data as `sad`; the credential's
      // own SAID is its `d`.
      const said = result.acdc?.sad?.d;
      if (typeof said !== "string")
        throw new Error("KERIA issued a credential but returned no SAID");
      return said;
    },

    async credentialChain(said: string): Promise<string> {
      // `true` asks for the CESR stream rather than the parsed credential:
      // the stream is the part a third party can verify.
      const chain = await client.credentials().get(said, true);
      if (typeof chain !== "string" || chain.length === 0)
        throw new Error(`no CESR chain for credential ${said}`);
      return chain;
    },

    async anchorSeal(name: string, digest: string): Promise<string> {
      // The seal shape CIP-0170 specifies: an interaction event whose data
      // carries the attested digest.
      const result = await client.identifiers().interact(name, [{ d: digest }]);
      await settleOp((await result.op()).name);
      return sequenceOf(name);
    },
  };
}

/**
 * Build an agent from the environment, or null when none is configured.
 *
 * Returning null rather than throwing is deliberate: an agent is required
 * to PUBLISH an attestation and irrelevant to reading one, so a deployment
 * that only reads should start cleanly without one.
 */
export async function agentFromEnv(
  env: Record<string, string | undefined>,
): Promise<IdentityAgent | null> {
  const url = env.KERIA_URL?.trim();
  const bootUrl = env.KERIA_BOOT_URL?.trim();
  const bran = env.KERIA_BRAN?.trim();
  const witnesses = (env.KERI_WITNESSES ?? "")
    .split(",")
    .map((w) => w.trim())
    .filter(Boolean);
  const witnessOobis = (env.KERI_WITNESS_OOBIS ?? "")
    .split(",")
    .map((w) => w.trim())
    .filter(Boolean);

  if (!url && !bootUrl && !bran) return null;
  if (!url || !bootUrl || !bran)
    throw new Error(
      "a partially configured agent is a misconfiguration: KERIA_URL, " +
        "KERIA_BOOT_URL and KERIA_BRAN are all required together",
    );

  return signifyAgent({
    url,
    bootUrl,
    bran,
    witnesses,
    witnessOobis,
    toad: env.KERI_TOAD ? Number(env.KERI_TOAD) : undefined,
    // Opt-in, and spelled out in the environment rather than inferred from
    // an empty witness list, so nobody reaches it by forgetting to set one.
    allowNoWitnesses: env.KERI_ALLOW_NO_WITNESSES === "true",
  });
}
