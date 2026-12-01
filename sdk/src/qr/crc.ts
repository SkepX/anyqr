/**
 * CRC-16/CCITT-FALSE — the checksum EMVCo merchant-presented QR codes carry
 * in tag 63.
 *
 * Parameters, from the CRC catalogue: polynomial 0x1021, initial value
 * 0xFFFF, input not reflected, output not reflected, no final XOR. Several
 * other CRC-16 variants share the 0x1021 polynomial and differ only in
 * these, so the catalogue's check value is in the tests: CRC of the ASCII
 * string "123456789" must be 0x29B1.
 *
 * It is computed over the entire payload up to AND INCLUDING the "6304"
 * that introduces the checksum field — a detail worth stating because
 * getting it wrong produces a checksum that looks plausible and validates
 * nothing.
 */
export function crc16Ccitt(input: string): number {
  const bytes = new TextEncoder().encode(input);
  let crc = 0xffff;
  for (const byte of bytes) {
    crc ^= byte << 8;
    for (let bit = 0; bit < 8; bit++) {
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc & 0xffff;
}

/** The checksum as the four uppercase hex characters tag 63 holds. */
export const crc16Hex = (input: string): string =>
  crc16Ccitt(input).toString(16).toUpperCase().padStart(4, "0");
