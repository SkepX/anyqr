#!/usr/bin/env python3
"""
Incept the witness and write its endpoint records, for a PUBLIC host.

This is the production counterpart of the block in `scripts/keria-local.sh`,
and it exists for the same reason that one does: `Hab.inceptCnfg` only
creates end-role and loc-scheme records when the Habery was built with a
config SECTION named for the Hab, `kli incept` offers no way to pass both a
config dir and a file name, and `kli witness start --config-dir` crashes on
`Configer.get(default=)` in keri 1.2.12. Without those records a resolving
agent fetches the witness's key event log and then has nowhere to POST
events, so inception hangs waiting for a receipt nobody asked for. It took
a while to find; it is three lines to fix.

THE URLS MUST BE PUBLIC. Locally the loc-scheme records point at
127.0.0.1, which is correct there and useless anywhere else: the records
are what a remote agent reads to learn where to reach this witness, so a
loopback address published to the world means nobody can get a receipt.
`WITNESS_PUBLIC_URL` is required for that reason and has no default.

Idempotent. Run it on every start; it inceptions on the first and only
rewrites endpoint records afterwards, which is what you want when the
public hostname changes.
"""
import os
import sys

from keri import help, kering
from keri.app import habbing

NAME = os.environ.get("WITNESS_NAME", "anyqr-witness")
PUBLIC_HTTP = os.environ.get("WITNESS_PUBLIC_URL", "").rstrip("/")
PUBLIC_TCP = os.environ.get("WITNESS_PUBLIC_TCP", "").rstrip("/")
SALT = os.environ.get("WITNESS_SALT", "")

if not PUBLIC_HTTP:
    sys.exit(
        "WITNESS_PUBLIC_URL is required and must be the address other agents\n"
        "will reach this witness on, e.g. https://witness.anyqr.cash\n"
        "A loopback address here publishes a witness nobody can receipt with."
    )
if not SALT:
    sys.exit(
        "WITNESS_SALT is required. It derives the witness's identifier, so\n"
        "it must be stable: generate once, store it as a secret, and never\n"
        "rotate it casually — a new salt is a new witness, and every\n"
        "attestation receipted by the old one loses its witness.\n"
        "Generate with:  python -c \"import secrets,base64; "
        "print('0A'+base64.urlsafe_b64encode(secrets.token_bytes(16)).decode()[:22])\""
    )

with habbing.openHby(name=NAME, base="", temp=False, salt=SALT.encode()) as hby:
    hab = hby.habByName(NAME)
    if hab is None:
        hab = hby.makeHab(name=NAME, transferable=False, wits=[], icount=1, isith="1")
        print(f"inceptioned witness {hab.pre}", flush=True)
    else:
        print(f"witness already inceptioned: {hab.pre}", flush=True)

    stamp = help.nowIso8601()
    msgs = bytearray()
    msgs.extend(hab.makeEndRole(eid=hab.pre, role=kering.Roles.controller, stamp=stamp))
    # The scheme MUST match the URL's own scheme. keripy's /loc/scheme
    # handler compares them and, when they disagree, discards the reply
    # without raising -- so a https:// url declared as "http" leaves no
    # loc record, no error, and a witness whose OOBI tells nobody where
    # to reach it. Inception against it then hangs waiting for a receipt
    # that was never asked for. Measured: https+http stores nothing,
    # https+https and http+http both store.
    http_scheme = "https" if PUBLIC_HTTP.startswith("https://") else "http"
    msgs.extend(hab.makeLocScheme(url=PUBLIC_HTTP + "/", scheme=http_scheme, stamp=stamp))
    if PUBLIC_TCP:
        msgs.extend(hab.makeLocScheme(url=PUBLIC_TCP + "/", scheme="tcp", stamp=stamp))
    hab.psr.parse(ims=bytearray(msgs))

    recorded = hby.db.locs.get(keys=(hab.pre, http_scheme))
    print(f"endpoint: {recorded.url if recorded else '(none)'}", flush=True)

    # Written where the other services and the operator can read it: the
    # AID is needed in the app's KERI_WITNESSES and in KERIA's iurls, and
    # it is derived from the salt rather than chosen.
    aid_path = os.path.join(os.environ.get("KERI_DIR", "/usr/local/var/keri"),
                            "witness.aid")
    with open(aid_path, "w", encoding="utf-8") as fh:
        fh.write(hab.pre)
    print(f"\nWITNESS AID: {hab.pre}", flush=True)
    print(f"OOBI: {PUBLIC_HTTP}/oobi/{hab.pre}/controller", flush=True)
