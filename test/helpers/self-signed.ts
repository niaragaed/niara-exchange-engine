import { generateKeyPairSync, sign } from "node:crypto";

/**
 * TEST ONLY: a throwaway self-signed Ed25519 certificate for 127.0.0.1 and localhost,
 * made in memory for loopback TLS servers in the tests (nothing is written to disk and
 * nothing leaves the machine). Built by hand in DER because node:crypto signs but does
 * not issue certificates.
 */
export interface TestCertificate {
  cert: string;
  key: string;
}

const len = (n: number): number[] => (n < 0x80 ? [n] : n < 0x100 ? [0x81, n] : [0x82, n >> 8, n & 0xff]);
const tlv = (tag: number, ...parts: Buffer[]): Buffer => {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag, ...len(body.length)]), body]);
};
const seq = (...p: Buffer[]) => tlv(0x30, ...p);
const oid = (hex: string) => tlv(0x06, Buffer.from(hex, "hex"));

export function testCertificate(): TestCertificate {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const ed25519 = seq(oid("2b6570")); // 1.3.101.112
  const name = tlv(0x31, seq(oid("550403"), tlv(0x0c, Buffer.from("niara-test-localhost")))); // CN
  const validity = seq(tlv(0x17, Buffer.from("250101000000Z")), tlv(0x17, Buffer.from("491231235959Z")));
  const san = seq(tlv(0x82, Buffer.from("localhost")), tlv(0x87, Buffer.from([127, 0, 0, 1])));
  const extensions = tlv(0xa3, seq(seq(oid("551d11"), tlv(0x04, san)))); // subjectAltName
  const tbs = seq(
    tlv(0xa0, tlv(0x02, Buffer.from([2]))), // v3
    tlv(0x02, Buffer.from([1])),
    ed25519,
    seq(name),
    validity,
    seq(name),
    publicKey.export({ type: "spki", format: "der" }),
    extensions,
  );
  const der = seq(tbs, ed25519, tlv(0x03, Buffer.concat([Buffer.from([0]), sign(null, tbs, privateKey)])));
  const b64 = der.toString("base64").replace(/(.{64})/g, "$1\n");
  return {
    cert: `-----BEGIN CERTIFICATE-----\n${b64.trim()}\n-----END CERTIFICATE-----\n`,
    key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
}
