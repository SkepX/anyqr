# The ten corridors

What anyqr reads from a shop's QR code in each country, what that reading
rests on, and what it does not cover. The code is `sdk/src/qr/`; the
payloads behind every claim here are in `sdk/src/__tests__/qr-schemes.test.ts`,
each with its source and each with a checksum that verifies.

## How a payment reaches the shop

On UPI the shop's address (its VPA) is enough to pay with, so that is what
travels: the buyer's phone encrypts it to the merchant who accepted, and the
merchant's desk rebuilds a UPI code with the amount filled in.

Everywhere else the identifier in the code is usually not something a
person can type into a bank app (a QRIS merchant number, a Yape token, a
Mercado Pago point of sale). So the shop's **whole code** travels,
encrypted the same way, and the merchant's desk shows it exactly as the
buyer scanned it. The merchant scans it with their own bank app, which reads
the scheme's fields itself.

This matters for what a wrong reading can cost. Our parser decides the
corridor, the currency, and what both sides are shown as the payee. It does
not decide where the money goes; the shop's own code and the merchant's
bank do.

## What is read, per corridor

| Country | Codes read | Shown as the payee | Rests on |
| --- | --- | --- | --- |
| India | UPI links (`upi://pay?pa=…`) | The VPA | NPCI's link format |
| Brazil | Pix BR Code (`br.gov.bcb.pix`) | The Pix key | Banco Central do Brasil |
| Indonesia | QRIS | The NMID (the number printed on the shop's sticker), else the merchant PAN | Bank Indonesia's SNAP API and four payment providers' references. ASPI's payload specification is not public. |
| Vietnam | VietQR on NAPAS247 (AID `A000000727`, tag 38) | Bank BIN and account, card or merchant id, by service code | NAPAS "QR Code Format" v1.5.2 |
| Thailand | Thai QR Payment: PromptPay transfer (tag 29) and bill payment (tag 30) | Mobile, national or tax ID, or e-wallet ID; biller and references | Bank of Thailand, 2019 guideline |
| Philippines | QR Ph merchant codes (`ph.ppmi.p2m`) and InstaPay person codes (`com.p2pqrpay`) | Acquirer BIC and merchant ID; bank BIC and account | PayMongo's API reference and published codes. PPMI's field specification is not public. |
| Peru | Yape (tag 39) and Plin codes | The code's token | Published codes only. BCRP's technical note is reserved. |
| Colombia | Bre-B keys and merchant codes on the EASPBV industry standard | The Bre-B key, else the merchant code | "Campos QR Code EMVCo" v1.5 (ACH Colombia, Redeban, Credibanco) |
| Ecuador | DeUna links (`https://pagar.deuna.app/…`) | The link's handle | Three payment providers' references and DeUna's own API collection |
| Argentina | Transferencias 3.0 codes from any acquirer (Mercado Pago, MODO, Naranja X…) | The shop's CBU or CVU when the code carries one, else its CUIT | BCRA Com. "A" 6425 and the CIMPRA bulletins |

A code from one of these countries that none of the rules recognises still
resolves, by its country code, and the shop's code still travels to the
merchant. It is marked `confidence: "convention"`, and the app does not take
an amount from it: one Peruvian bill format writes céntimos where EMVCo
means soles, and a code read generically could do the same.

## What is not covered

- **India.** Shops' UPI links are read. An EMVCo-format Indian code
  (Bharat QR) is read generically and travels whole, like the other
  countries' codes.
- **Peru.** The formats above are the pre-standard ones. BCRP's Circular
  0028-2026 brings in a common "Estándar QR Perú" between mid-2027 and
  April 2028; the rules will need revisiting then. Izipay's merchant codes
  are read generically, and no Niubiz code was found to test with.
- **Ecuador.** There is no published national QR standard yet (the central
  bank has announced one). Only DeUna links are recognised. The samples are
  links a payment provider makes for one checkout, which expire in minutes.
  That a shop's printed DeUna sticker carries the same kind of link is
  likely, and was not confirmed from any source.
- **Colombia.** Nequi's older in-app codes (`bancadigital-…`) are not EMVCo
  and are not read. Bre-B codes are read whichever bank or wallet issued
  them, though no sample labelled as Nequi's was found to test with.
- **Argentina.** Mercado Pago's older link codes (`https://mpago.la/…`) are
  not read; its interoperable codes are.
- **Vietnam.** VNPAY's own codes (AID `A000000775`) are read generically.
- **Dispute proofs.** The bank-alert proof reads an Indian bank's UPI alert.
  Disputes in the other nine corridors go to the resolvers on the receipts
  both sides send.
- **Merchants.** A corridor being readable does not mean a merchant is
  there to take the order. The pay screen says when no merchant has quoted
  a corridor, and an order nobody accepts is refunded to the buyer.

## Checked end to end

On Preprod, with test wallets, three whole orders that were not Indian:
from a QRIS code (rupiah, which also has no minor unit), from a QR Ph
merchant code, and from the longest sample here, a 483-character Colombian
code. Each went through the picker, the pay screen, accept, the encrypted
hand-off and release. At the merchant's desk the QR on screen was decoded
and compared, character for character, with the code the buyer had scanned.
A sample code from each of the other countries was taken as far as the pay
screen.

The check stops where the merchant's bank app begins: no real payment was
made to a shop in these countries as part of it. That takes a merchant with
a bank account there.
