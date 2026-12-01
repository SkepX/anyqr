# Hosting the identity stack

Without this, the identity integration emits **nothing**. Not less — nothing.
`app/lib/keri.ts` returns null from `keriConfig()` when `NEXT_PUBLIC_KERIA_URL`
is unset, and that hides both the "Anchor my identity" affordance and the
merchant's rate-quote desk. A production deploy with no agent produces ₳0
on the identity track, silently, with no error anywhere.

That track already misses its floor on arithmetic — 1,000 anchors at a
measured 0.192 ADA is ₳192 against a ₳228 floor, closed only by merchant
rate quotes — so there is no slack to lose.

## What runs

| service | why |
| --- | --- |
| **wit1 / wit2 / wit3** | Receipt key events. Without a witness, an attestation's seal can only be checked by asking us, which is not verification. Three because `toad` — how many receipts an event needs — is a majority: with one witness it is 1, and that container becomes a single point of failure for every attestation anyone makes, for the whole measurement window. |
| **agent** (KERIA) | Holds the key event logs merchants seal into. The browser talks to it directly. |
| **schemas** | Serves the ACDC schema an AUTH_BEGIN's credential chain is issued against. |
| **caddy** | TLS for all three. A browser on https cannot call a plain-http agent. |

## Setup

1. Point seven hostnames at the machine. They must resolve **before** you
   start, or Caddy cannot get certificates:

   ```
   wit1.anyqr.cash
   wit2.anyqr.cash
   wit3.anyqr.cash
   keria.anyqr.cash          # admin  — the browser talks here
   keria-http.anyqr.cash     # agent-to-agent
   keria-boot.anyqr.cash     # creates agents
   schemas.anyqr.cash
   ```

2. Generate **three different** salts, once each:

   ```
   python3 -c "import secrets,base64; print('0A'+base64.urlsafe_b64encode(b'\x00\x00'+secrets.token_bytes(16)).decode()[2:24])"
   ```

   The two zero bytes are not decoration. A CESR `0A` salt is a 2-char
   code over a 16-byte value, and 16 is not a multiple of 3, so the
   encoding prepends two pad bytes and the code replaces their first two
   characters. Encode the raw 16 bytes without them and the pad bits
   land non-zero, which keripy rejects at startup with
   `ConversionError: Nonzero midpad bytes` -- an error that names
   neither the salt nor the generator. **92% of salts from the earlier
   form in this file were invalid**, so it mostly failed, and the 8%
   that worked made it look like bad luck rather than a bad command.

   Reusing one salt across the three gives them the same identifier —
   one witness wearing three hats. `toad` 2 would then be satisfied by a
   single machine, which is precisely what running three is meant to
   prevent. `keria:check` tests for this.

3. `cp .env.example .env`, fill it in, then run `./bootstrap.sh`. It
   refuses to start on a missing variable, a reused salt or a missing
   schema, because each of those is cheap to catch before Caddy asks
   Let's Encrypt for seven certificates and expensive afterwards. Plain
   `docker compose up -d` still works if you prefer.

4. Verify. Reachability is not the question — a stack can answer on every
   port and still be unable to produce a verifiable attestation:

   ```
   KERIA_URL=https://keria.anyqr.cash \
   KERIA_BOOT_URL=https://keria-boot.anyqr.cash \
   KERI_WITNESS_URL=https://wit1.anyqr.cash,https://wit2.anyqr.cash,https://wit3.anyqr.cash \
   ANYQR_SCHEMA_OOBI=https://schemas.anyqr.cash/oobi/EFh4LO2vKI2SdezGVOsWi5sn4VNSR1aJEfY6Y-W86kyZ \
   pnpm keria:check
   ```

   It prints the environment variables to set in the app, including the
   witness AID, which is derived from the salt rather than chosen.

5. Prove it end to end: `pnpm e2e:keri` against the deployment. Only a
   sealed attestation that a third party can verify from the witness
   counts as working.

## Two things that will bite

**The volumes are databases, not caches.** `agent-data` holds every
merchant's key event log and each `wit*-data` holds that witness's. Lose
them and every attestation ever anchored becomes unverifiable — the
digests stay on Cardano, but the logs proving who sealed them are gone,
and nothing on chain can reconstruct them.

The volumes mount at `/usr/local/var/keri`, which is where keripy's
Filer actually writes — not a preference. `./backup.sh` snapshots all four. It uses `mdb_copy` where it finds a
database, because copying a live LMDB file can capture a torn write that
looks fine until the day you restore it. Schedule it, and verify one:

```
./backup.sh                                    # writes ./backups
./backup.sh --verify backups/wit1-data-….tar.gz
```

A backup that has never been restored is a hypothesis.

**The witness salt is the witness's identity.** A new salt is a new
witness, and every attestation the old one receipted loses the witness
that vouched for it. Generate once, store as a secret, do not rotate
casually.

## What this deliberately does not host

**The merchants' keys.** The bran — the passcode that controls a
merchant's identity — is derived in their browser from a signature by
their own wallet, and never leaves it. Hosting the agent must not turn
into holding the keys: a server that could sign as a merchant is the same
class of problem as the relayer key this project removed. If a future
change makes the server able to produce a merchant's bran, that is a
redesign, not an optimisation.

## Still to do here

**An anyqr issuer AID with a credential registry**, held separately from
the desks. `e2e:authority` currently creates both the issuer and the desk
in one local agent, which is fine for proving the four verification steps
and wrong for production: an AUTH_BEGIN's credential chain should be
issued by a party other than the desk it vouches for. In production the
issuer is anyqr's own agent and the desk's is the merchant's.

**Spreading the witnesses.** Three containers on one machine survive a
crashed process, not a dead host. Once the stack is proven, moving one or
two witnesses to separate machines is the difference between surviving a
restart and surviving an outage — each needs only its own salt, hostname
and volume.
