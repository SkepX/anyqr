# Questions for the Catalyst ticket

**Status: not sent.** Catalyst answered six specific points in writing and
invited further questions in the same ticket. Question 1 is the one that
decides a significant piece of engineering, so it is worth having the
answer in writing before building on an interpretation.

---

**1. The conformance bar for §6.7.**

Must an identity transaction pass full CIP-0170 verification — an
`AUTH_BEGIN` published and unsuperseded, a seal at the quoted sequence in
the signer's key event log, and the attestation falling inside that
authority period — or does a well-formed `ATTEST` with a valid CESR AID and
a digest that recomputes suffice?

This decides whether we must run KERIA infrastructure for the measurement
window. Our anchors today are well-formed CESR with digests that round-trip
off the chain, and they are not seal-backed, because a key event log needs
an agent.

**2. §3.3 and the agent.**

A KERIA agent would issue AIDs and hold encrypted key material, but would
never submit or pay for the Cardano transaction — the buyer or merchant
signs and pays it from their own wallet. Does the agent's involvement make
any part of that an own-wallet transaction?

**3. The declared identifier.**

For an identity transaction to count, is the declared identifier metadata
label 1170 (our application record), label 170 (the CIP-0170 envelope), or
both? Our footprint currently declares both, plus the CIP-20 message tag.

**4. Does `AUTH_BEGIN` itself count** as an identity transaction, when the
party signs and pays for it? It is a prerequisite for any attestation, so
it is activity we will generate either way.

**5. Label 1170 is not yet claimed in CIP-10.** Does anchoring at an
unregistered label affect validity for counting? The registration is
drafted and ready to file.

**6. A measured fee gap, for information.**

Running the flow on Preprod gives us real numbers rather than estimates.
Escrow transactions execute a Plutus script and cost about 0.36 ada, above
the ~0.31 we modelled — so the stablecoin fee target arrives before the
transaction count does.

Identity is the other way round. An anchor is a metadata transaction with
no script, costing about 0.19 ada, so the declared 1,000 anchors yield
roughly ₳192 against a ₳310 target; reaching ₳310 needs about 1,600. Since
the per-epoch floors are denominated in ada, that is what binds.

We read §6.7 as making merchant rate quotes the way to close that gap, and
we have implemented them as attestations for exactly that reason. If that
reading is wrong we would rather know now.
