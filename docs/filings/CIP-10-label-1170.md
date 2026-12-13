# CIP-10 registration for metadata label 1170

**Status: not filed.** This is the entry ready to submit. Label 1170 is
unregistered, and the SDK's own schema flags it as provisional — until it
is claimed, another project can write at the same label and an indexer has
no way to tell the payloads apart.

Filing it is calendar time, not development time: a pull request against
`cardano-foundation/CIPs` followed by editor review. Starting late cannot
be recovered by working harder, which is why this is written out rather
than left as a task.

**Yes, it requires a pull request.** There is no form and no API. The
CIP-0010 README says to register a label by submitting "a pull request
against this file", and to "include background information about your
project and/or documentation of the label if available (and state your
intended usage if not)".

## Checked against the live registry

Verified directly against `master`, because an earlier draft of this
document had the entry in a shape the registry would have rejected:

- **Label 1170 is free.** 56 labels are registered; 1170 is not one.
- **Label 170 is already registered**, as `CIP-0170 - KERI-backed metadata
  attestations`. The standard this project implements is real and claimed,
  which is also the argument for the numbering below.
- **Label 674 is registered** to `CIP-0020 - Transaction message/comment
  metadata`, which is the label the adoption footprint's `anyqr/1` tag
  rides on. Nothing to file there.

## Where it goes

`CIP-0010/registry.json` in `cardano-foundation/CIPs` — a flat JSON array,
two-space indented, stored in ascending label order. 1170 belongs between
the existing `1113` and `1226` entries.

## The entry

`registry.schema.json` sets `additionalProperties: false` and permits
exactly two fields, both required: `transaction_metadatum_label` (integer)
and `description` (string, max 256 characters). An entry carrying a
`name`, `label` or `url` field fails validation — so everything about the
project goes in the pull request body, not the entry.

```json
  {
    "transaction_metadatum_label": 1170,
    "description": "anyqr - identity, rate quote and reputation records accompanying CIP-0170 attestations at label 170"
  },
```

99 characters, within the 256 limit and in line with the registry's own
habit — the longest description in use is 159, and the convention is
either `CIP-XXXX - purpose` or `Project - purpose`.

## What to say in the pull request

Label 170 carries the CIP-0170 attestation envelope, which establishes
authority and is deliberately opaque to the application. 1170 carries the
meaning — what was attested — so an indexer can verify the first without
understanding the second, and the application's payload can change without
touching the standard. The numbering mirrors that relationship, and label
170 is already registered to CIP-0170.

Intended usage, which the README asks for explicitly: merchant and buyer
identity records, Reclaim claim hashes, merchant rate quotes, and
reputation attestations, for a non-custodial stablecoin-to-QR payment
protocol. Payload shapes are defined in `sdk/src/identity/schema.ts`,
versioned with a `v` field, and discriminated by `kind` (`identity`,
`claim`, `reputation`, `quote`). Repository:
`https://github.com/SkepX/anyqr`.

Worth mentioning that the attestations are live on Preprod and
independently verifiable — `pnpm e2e:authority` demonstrates all four
CIP-0170 verification steps, with the seal checkable from a witness rather
than from us. A registration request backed by working transactions is an
easier review than one backed by a plan.

## Also unregistered

The adoption footprint declares a CIP-20 message tag, `anyqr/1`, at label
674. The label needs no registration; the tag string is ours and is
declared at `/api/footprint`. If Catalyst expects the tag registered
somewhere specific, that is worth asking in the ticket alongside the
questions below.
