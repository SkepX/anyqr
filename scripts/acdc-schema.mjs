// Build the anyqr merchant-desk ACDC schema and compute its SAID.
//
// An AUTH_BEGIN publishes the credential chain that establishes why an AID
// may attest. A chain needs a credential, a credential needs a schema, and
// an ACDC schema is self-addressing: its `$id` IS the digest of the schema
// with `$id` blanked. So the schema cannot be written by hand — the
// identifier has to be computed from the bytes, and any later edit changes
// it.
//
// Nested blocks are saidified before the top level, because the outer
// digest covers the inner `$id`s. Doing it the other way round produces a
// schema whose own SAID is correct and whose attribute block's is not,
// which keripy accepts and a strict verifier does not.
//
// Usage: node acdc-schema.mjs          # print the SAID and write the file
//        node acdc-schema.mjs --check  # verify the file on disk still matches
import { mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { Saider, Serials, ready } from "signify-ts";

await ready();

const OUT_DIR = new URL("./schema/", import.meta.url).pathname;

/**
 * The credential anyqr issues to a merchant desk.
 *
 * Deliberately thin. It says this AID is a desk anyqr recognises, on these
 * corridors, bound to this Cardano key hash — nothing about the desk's
 * trustworthiness, which is what the reputation attestations are for. A
 * credential that claimed more than the issuer can know would be worse
 * than none.
 */
function build() {
  // Saidified first: the outer digest covers this block's `$id`.
  const attributes = {
    $id: "",
    description: "Attributes of an anyqr merchant desk credential",
    type: "object",
    properties: {
      d: { description: "Attributes block SAID", type: "string" },
      i: { description: "Desk AID — who the credential is about", type: "string" },
      dt: {
        description: "Issuance date-time",
        type: "string",
        format: "date-time",
      },
      pkh: {
        description: "Cardano payment key hash the desk settles with, hex",
        type: "string",
      },
      corridors: {
        description: "Corridors the desk is recognised on, RAIL:CCY, comma separated",
        type: "string",
      },
    },
    additionalProperties: false,
    required: ["d", "i", "dt", "pkh"],
  };

  const [, saidifiedAttrs] = Saider.saidify(
    attributes,
    undefined,
    Serials.JSON,
    "$id",
  );

  const schema = {
    $id: "",
    $schema: "http://json-schema.org/draft-07/schema#",
    title: "AnyqrMerchantDesk",
    description:
      "A desk anyqr recognises for settling QR payments, bound to a Cardano key hash.",
    type: "object",
    credentialType: "AnyqrMerchantDesk",
    version: "1.0.0",
    properties: {
      v: { description: "Credential version string", type: "string" },
      d: { description: "Credential SAID", type: "string" },
      u: { description: "One time use nonce", type: "string" },
      i: { description: "Issuer AID", type: "string" },
      ri: { description: "Credential registry SAID", type: "string" },
      s: { description: "Schema SAID", type: "string" },
      a: {
        oneOf: [
          { description: "Attributes block SAID", type: "string" },
          saidifiedAttrs,
        ],
      },
    },
    additionalProperties: false,
    required: ["v", "d", "i", "ri", "s", "a"],
  };

  const [saider, saidified] = Saider.saidify(
    schema,
    undefined,
    Serials.JSON,
    "$id",
  );
  return { said: saider.qb64, schema: saidified };
}

const { said, schema } = build();

if (process.argv.includes("--check")) {
  const path = `${OUT_DIR}${said}.json`;
  if (!existsSync(path)) {
    console.error(`MISSING  ${path}\nrun: node acdc-schema.mjs`);
    process.exit(1);
  }
  const onDisk = readFileSync(path, "utf8");
  const expected = JSON.stringify(schema);
  if (onDisk !== expected) {
    console.error(`CHANGED  ${path} no longer matches its SAID`);
    process.exit(1);
  }
  console.log(`OK  ${said}`);
  process.exit(0);
}

mkdirSync(OUT_DIR, { recursive: true });
// Serialised exactly as it was digested. Re-indenting it would change the
// bytes and break the SAID, so this is written compact on purpose.
writeFileSync(`${OUT_DIR}${said}.json`, JSON.stringify(schema));
console.log(`schema SAID  ${said}`);
console.log(`written      schema/${said}.json`);
console.log(`\nServe it with:  node schema-server.mjs`);
console.log(`Then resolve:   http://127.0.0.1:7723/oobi/${said}`);
