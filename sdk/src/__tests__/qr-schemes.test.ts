/**
 * Each national scheme, read from payloads published by people who work
 * with that scheme: a regulator's or processor's documents, a payment
 * provider's API reference, or an open-source library's test vectors.
 *
 * Every payload here is copied verbatim from the source beside it and its
 * checksum verifies, which is what makes it evidence: a payload typed from
 * memory would fail the CRC. Most are the publishers' own samples. Peru
 * publishes none (its technical note is reserved), so those are the test
 * vectors open-source wallets use: opaque tokens that name nobody.
 */
import { describe, expect, it } from "vitest";
import {
  CORRIDORS,
  accountConfidence,
  crcValid,
  parseDeuna,
  parseQr,
  withCrc,
  type Rail,
} from "../index.js";

interface Sample {
  what: string;
  source: string;
  payload: string;
  rail: Rail;
  address: string;
  kind: string;
  currency: string;
  amount?: number;
  /** Tag 59 as the payee's name; null where the scheme only puts filler there. */
  name?: string | null;
}

const SAMPLES: Sample[] = [
  /* ---- Thailand: Thai QR Payment / PromptPay ------------------------- */
  // Field meanings: Bank of Thailand, "Standardized Thai QR Code for
  // Payment Transactions" (2019), section 2.3.
  {
    what: "PromptPay, mobile number, static",
    source: "https://github.com/dtinth/promptpay-qr/blob/master/index.test.js",
    payload: "00020101021129370016A000000677010111011300668012345675802TH530376463046197",
    rail: "PromptPay",
    address: "0801234567",
    kind: "PromptPay mobile",
    currency: "THB",
  },
  {
    what: "PromptPay, national ID, static",
    source: "https://github.com/dtinth/promptpay-qr/blob/master/index.test.js",
    payload: "00020101021129370016A000000677010111021311111111111115802TH530376463047B5A",
    rail: "PromptPay",
    address: "1111111111111",
    kind: "PromptPay national or tax ID",
    currency: "THB",
  },
  {
    what: "PromptPay, e-wallet ID, static",
    source: "https://github.com/dtinth/promptpay-qr/blob/master/index.test.js",
    payload: "00020101021129390016A00000067701011103150123456789012345802TH530376463049781",
    rail: "PromptPay",
    address: "012345678901234",
    kind: "PromptPay e-wallet ID",
    currency: "THB",
  },
  {
    what: "PromptPay, mobile number, dynamic with an amount",
    source: "https://github.com/maythiwat/promptparse/blob/d616c9a59e1f4756bc5893237d8423c94f6cf409/src/index.test.ts",
    payload: "00020101021229370016A0000006770101110113006681222333353037645802TH540530.0063043CAD",
    rail: "PromptPay",
    address: "0812223333",
    kind: "PromptPay mobile",
    currency: "THB",
    amount: 30,
  },
  {
    what: "Thai bill payment, biller and reference 1",
    source: "https://github.com/maythiwat/promptparse/blob/d616c9a59e1f4756bc5893237d8423c94f6cf409/src/index.test.ts",
    payload: "00020101021130550016A0000006770101120115099999999999990021211122233344453037645802TH63043EE7",
    rail: "PromptPay",
    address: "099999999999990:111222333444",
    kind: "PromptPay biller and references",
    currency: "THB",
  },
  {
    what: "Thai bill payment, both references and an amount",
    source: "https://github.com/maythiwat/promptparse/blob/d616c9a59e1f4756bc5893237d8423c94f6cf409/src/index.test.ts",
    payload:
      "00020101021230650016A00000067701011201150994000165501000212123456789012030667042953037645802TH54073649.2263044534",
    rail: "PromptPay",
    address: "099400016550100:123456789012:670429",
    kind: "PromptPay biller and references",
    currency: "THB",
    amount: 3649.22,
  },

  /* ---- Philippines: QR Ph (merchant) and InstaPay QR (person) -------- */
  // The field-level specification is held by PPMI and not public; the
  // meanings below come from PayMongo's API reference, which prints each
  // field beside the payload it produces, and agree with every sample.
  {
    what: "QR Ph merchant code, static (PayMongo)",
    source: "https://docs.paymongo.com/reference/generate-mpm-qr",
    payload:
      "00020101021128810011ph.ppmi.p2m0111PAEYPHM2XXX0324txo6s7rUaoPHLJvNcwQEbsG7041275337897818905030105204893153036085802PH591812D Wallet account6004Lipa61050421762300012ph.ppmi.qrph0503R1M0803***88470012ph.ppmi.qrph0127qr_d6750d7621e3c4df7a2474786304201A",
    rail: "QRPh",
    address: "PAEYPHM2XXX:txo6s7rUaoPHLJvNcwQEbsG7",
    kind: "acquirer and merchant ID",
    currency: "PHP",
    name: "12D Wallet account",
  },
  {
    what: "QR Ph merchant code, dynamic with an amount (PayMongo)",
    source: "https://docs.paymongo.com/reference/generate-mpm-qr",
    payload:
      "00020101021228810011ph.ppmi.p2m0111PAEYPHM2XXX0324txo6s7rUaoPHLJvNcwQEbsG704127533789781890503010520489315303608540512.505802PH591812D Wallet account6004Lipa61050421762300012ph.ppmi.qrph0503R1M0803***88470012ph.ppmi.qrph0127qr_2b384e43e6fb391e2cb1d2a66304FAEE",
    rail: "QRPh",
    address: "PAEYPHM2XXX:txo6s7rUaoPHLJvNcwQEbsG7",
    kind: "acquirer and merchant ID",
    currency: "PHP",
    amount: 12.5,
    name: "12D Wallet account",
  },
  {
    what: "QR Ph merchant code acquired by GCash, no account subtag",
    source: "https://github.com/AbrahamOsmondE/emvqr-parser/blob/a860fa7b3dcc4f96bb6be35210b4f2e1c1b20ab8/README.md",
    payload:
      "00020101021128620011ph.ppmi.p2m0111GXCHPHM2XXX032121702000005469871609905030005204581453036085802PH5917S and R MBTC 91826006Taguig6104163062650012ph.ppmi.qrph0308SRSU002005212170500000669901340940708GEN0035163049EE7",
    rail: "QRPh",
    address: "GXCHPHM2XXX:217020000054698716099",
    kind: "acquirer and merchant ID",
    currency: "PHP",
    name: "S and R MBTC 9182",
  },
  {
    // The same GUI appears again inside tag 62 (additional data): only a
    // template in the merchant-account range names the payee.
    what: "QR Ph merchant code acquired by BDO, GUI repeated outside the account range",
    source: "https://github.com/qrph/qrph/blob/9f6f5a3d2d65867c725b62ee0d2f428e6db1f4c5/packages/qrph/src/decodeQRPH.test.ts",
    payload:
      "00020101021128650011ph.ppmi.p2m0111BNORPHMMXXX031091843340270410918433402705033105204581453036085802PH5920SANS RIVAL FOOD DEVE6015NEGROS ORIENTAL62560011ph.ppmi.p2m0525116540002715169960576232907083614093088320012ph.ppmi.qrph011211654000271563047EB6",
    rail: "QRPh",
    address: "BNORPHMMXXX:9184334027",
    kind: "acquirer and merchant ID",
    currency: "PHP",
    name: "SANS RIVAL FOOD DEVE",
  },
  {
    what: "InstaPay person-to-person code, dynamic (PayMongo)",
    source: "https://docs.paymongo.com/reference/generate-qr",
    payload:
      "00020101021227770012com.p2pqrpay0111PAEYPHM2XXX02089996440304129858893861530514+63-99137298615204601653036085406123.455802PH5913ENG-19818-ged6006Manila62980012com.p2pqrpay0103***0214+63-99137298620303***0408LOYALTY10506test120605cust10708123456780803***6304ED03",
    rail: "QRPh",
    address: "PAEYPHM2XXX:985889386153",
    kind: "bank and account",
    currency: "PHP",
    amount: 123.45,
    name: "ENG-19818-ged",
  },
  {
    // GCash puts a constant in subtag 03 that is the same for every payee;
    // the payee is the token in 04.
    what: "InstaPay person-to-person code from GCash, static",
    source: "https://github.com/qrph/qrph/blob/9f6f5a3d2d65867c725b62ee0d2f428e6db1f4c5/packages/qrph/src/decodeQRPH.test.ts",
    payload:
      "00020101021127830012com.p2pqrpay0111GXCHPHM2XXX02089996440303152170200000006560417DWQM4TK3JDNWF7Y0M5204601653036085802PH5910DCDELIGHTS6011HOLY SPIRIT6104123463045D31",
    rail: "QRPh",
    address: "GXCHPHM2XXX:DWQM4TK3JDNWF7Y0M",
    kind: "bank and account",
    currency: "PHP",
    name: "DCDELIGHTS",
  },

  /* ---- Vietnam: VietQR on NAPAS247 ----------------------------------- */
  // NAPAS, "Technical Specifications on NAPAS QR Switching, Part IV: QR
  // Code Format" v1.5.2, section 6: the specification's own examples.
  {
    what: "VietQR, transfer to a card, static (NAPAS spec 6.3.2)",
    source: "https://web.archive.org/web/20250712050404/https://kiemtrabank.com/documents/QR_Format_T&C_v1.5.2_EN_102022.pdf",
    payload: "00020101021138600010A00000072701300006970403011697040311012345670208QRIBFTTC53037045802VN63044F52",
    rail: "VietQR",
    address: "970403:9704031101234567",
    kind: "bank and card",
    currency: "VND",
  },
  {
    what: "VietQR, transfer to an account, dynamic (NAPAS spec 6.3.3)",
    source: "https://web.archive.org/web/20250712050404/https://kiemtrabank.com/documents/QR_Format_T&C_v1.5.2_EN_102022.pdf",
    payload:
      "00020101021238570010A00000072701270006970403011300110123456780208QRIBFTTA530370454061800005802VN62340107NPS68690819thanh toan don hang63042E2E",
    rail: "VietQR",
    address: "970403:0011012345678",
    kind: "bank and account",
    currency: "VND",
    amount: 180000,
  },
  {
    // No service code: the spec reads that as a merchant payment, so the
    // number is a merchant id and not an account anyone could transfer to.
    what: "VietQR, merchant payment with no service code (NAPAS spec 6.1.3)",
    source: "https://web.archive.org/web/20250712050404/https://kiemtrabank.com/documents/QR_Format_T&C_v1.5.2_EN_102022.pdf",
    payload:
      "00020101021238480010A000000727013000069704030116211299504460402552045812530370454061800005802VN5910PHUONG CAC6005HANOI62110307NPS6869630479EE",
    rail: "VietQR",
    address: "970403:2112995044604025",
    kind: "bank and merchant ID",
    currency: "VND",
    amount: 180000,
    name: "PHUONG CAC",
  },
  {
    what: "VietQR, an alphanumeric wallet account",
    source: "https://github.com/xuannghia/vietnam-qr-pay",
    payload:
      "00020101021138620010A000000727013200069710250118PSP1234567890000000208QRIBFTTA53037045802VN62190515MOMOW2W123456786304821F",
    rail: "VietQR",
    address: "971025:PSP123456789000000",
    kind: "bank and account",
    currency: "VND",
  },

  /* ---- Indonesia: QRIS ----------------------------------------------- */
  // ASPI's payload specification is not public. The layout (acquirer
  // template: 01 merchant PAN; tag 51: 02 NMID) is the one Bank
  // Indonesia's SNAP API and these providers' references agree on.
  {
    what: "QRIS, dynamic (Antom)",
    source: "https://docs.antom.com/ac/antomop/qris.md",
    payload:
      "00020101021226670016COM.NOBUBANK.WWW01189360050300000862130214020900006839930303UBE51440014ID.CO.QRIS.WWW0215ID20221517570460303UBE52045499530336054035005802ID59042C2P6013Jakarta Barat610511410624601140315041299373206091113322490703A010804POSP6304A241",
    rail: "QRIS",
    address: "ID2022151757046",
    kind: "QRIS merchant ID (NMID)",
    currency: "IDR",
    amount: 500,
    name: "2C2P",
  },
  {
    what: "QRIS, dynamic with a decimal amount and a fee (DOKU)",
    source: "https://developers.doku.com/accept-payments/direct-api/snap/integration-guide/qris",
    payload:
      "00020101021226530012COM.DOKU.WWW0118936008990000002997020429970303UMI51440014ID.CO.QRIS.WWW0215ID20200622029970303UMI52045411530336054071200.255502025606500.525802ID5911Green Pages6007Jakarta61051312062430703K455032a98757c8dbc6434ab5dd4c55d9092d9a6304F6EA",
    rail: "QRIS",
    address: "ID2020062202997",
    kind: "QRIS merchant ID (NMID)",
    currency: "IDR",
    amount: 1200.25,
    name: "Green Pages",
  },
  {
    what: "QRIS, dynamic (Finpay)",
    source: "https://docs.finpay.id/api-reference/finpay-pg/snap/qris/generate-qr",
    payload:
      "00020101021226620013ID.FINPAY.WWW01189360077732007160010212FM20071600010303UKE51410014ID.CO.QRIS.WWW0212ID12345678910303UKE520458145303360540410005502025602505802ID5909Test Sogi6015JAKARTA SELATAN61051271062100706finnet630490FF",
    rail: "QRIS",
    address: "ID1234567891",
    kind: "QRIS merchant ID (NMID)",
    currency: "IDR",
    amount: 1000,
    name: "Test Sogi",
  },
  {
    what: "QRIS, static, the customer enters the amount",
    source: "https://github.com/muhakmal/qris-parser",
    payload:
      "00020101021126570011ID.DANA.WWW011893600009150000000002090000000010303UMI51440014ID.CO.QRIS.WWW0215ID10200000000010303UMI5204581253033605802ID5909TEST SHOP6007JAKARTA61051234062070703A0163048827",
    rail: "QRIS",
    address: "ID1020000000001",
    kind: "QRIS merchant ID (NMID)",
    currency: "IDR",
    name: "TEST SHOP",
  },

  /* ---- Colombia: Bre-B keys on the EASPBV industry standard ---------- */
  // "Campos QR Code EMVCo, Estándar de Industria" v1.5 (ACH Colombia,
  // Redeban, Credibanco): tag 26 `CO.COM.<network>.LLA` is the Bre-B key.
  {
    what: "Colombia, Bre-B alias on the Credibanco network, static (Cobre)",
    source: "https://docs.cobre.com/create-a-counterparty-25933229e0.md",
    payload:
      "00020101021126320014CO.COM.CRB.LLA0410@CBRNEM3SA49250014CO.COM.CRB.RED0103CRB520400005303170540105802CO5918Pexto Colombia SAS6006BOGOTA610611011185260014CO.COM.CRB.INC01040.0090560016CO.COM.CRB.TRXID0132958b636a7d3e404585c0eda76d7689db91860014CO.COM.CRB.SEC0164a26ed16db9812eb18c4adbae362b1c63c4f4f024e1ecf2f740fece847a0a7b0c80270016CO.COM.CRB.CANAL0103POS81250015CO.COM.CRB.CIVA01020382260014CO.COM.CRB.IVA01040.0083270015CO.COM.CRB.BASE01040.0084250015CO.COM.CRB.CINC0102036304FDA5",
    rail: "Nequi",
    address: "@CBRNEM3SA",
    kind: "Bre-B key (alias)",
    currency: "COP",
    name: "Pexto Colombia SAS",
  },
  {
    what: "Colombia, Bre-B alias on the ACH network, dynamic",
    source: "https://github.com/idvillota/restaurant-api/blob/cde74cd5e6b6/tests/Restaurant.Tests.Unit/Application/Sales/BreBQrPayloadTests.cs",
    payload:
      "00020101021226300014CO.COM.ACH.LLA0408@kamin0149250014CO.COM.ACH.RED0103ACH50290013CO.COM.ACH.CU0108@kamin01520400005303170540410005802CO5905Kamin60051100161051100162140704000008020080270016CO.COM.ACH.CANAL0103APP81250015CO.COM.ACH.CIVA01020282230014CO.COM.ACH.IVA0101083240015CO.COM.ACH.BASE0101084250015CO.COM.ACH.CINC01020285230014CO.COM.ACH.INC0101090300016CO.COM.ACH.TRXID010620004091460014CO.COM.ACH.SEC0124RKF/mxYcjwdvtISAkrIbpqap63042B49",
    rail: "Nequi",
    address: "@kamin01",
    kind: "Bre-B key (alias)",
    currency: "COP",
    amount: 1000,
    name: "Kamin",
  },
  {
    // The older acquirer shape: no key, tags in no particular order, and
    // subtag 01 written before 00. The shop is its merchant code in tag
    // 50; tag 49, the lowest template, is only the network ("RBM").
    what: "Colombia, a Redeban acquirer code with no Bre-B key",
    source: "https://github.com/oscariasADL/Proyectos_autoaprendizaje/blob/66e59d12b7b4/MicroFrontend/appMicro/src/app/modules/qr/constants/qr.constants.ts",
    payload:
      "0002015502020102125606243.005802CO5910ABCDEF S.A49250103RBM0014CO.COM.RBM.RED9028010433270016CO.COM.RBM.TRXID80270103POS0016CO.COM.RBM.CANAL91460124xKyb54CfRMcHCQKIbxuuSFZP0014CO.COM.RBM.SEC81250102020015CO.COM.RBM.CIVA601211001 BOGOTA8227010580.000014CO.COM.RBM.IVA50290108102030400013CO.COM.RBM.CU833001072000.000015CO.COM.RBM.BASE62180708PAXCOM1108020084250102020015CO.COM.RBM.CINC520457128527010555.000014CO.COM.RBM.INC530317064200002ES0110ABCDEF S.A540450006304D141",
    rail: "Nequi",
    address: "10203040",
    kind: "merchant code",
    currency: "COP",
    amount: 5000,
    name: "ABCDEF S.A",
  },

  /* ---- Peru: Yape and Plin ------------------------------------------- */
  // BCRP's technical note is reserved; these shapes are read from codes.
  // Tag 59 is filler on personal codes, so no name is reported.
  {
    what: "Yape, a bare token in tag 39",
    source: "https://github.com/p2pdotme/p2pdotme-sdk/blob/3c54ad21485d/test/qr-parsers/pen.test.ts",
    payload: "0002010102113932acfba6cb922753c690f09280f365d7a25204561153036045802PE5906YAPERO6004Lima6304ECE9",
    rail: "Yape",
    address: "acfba6cb922753c690f09280f365d7a2",
    kind: "Yape code",
    currency: "PEN",
    name: null,
  },
  {
    // Top-level tags out of numeric order, as BBVA writes them.
    what: "Plin (BBVA), token in subtag 00 beside the network label",
    source: "https://github.com/read424/walrex-contable/blob/ec2578d02275/src/test/java/org/walrex/domain/service/EmvQrServiceTest.java",
    payload:
      "0002015802PE0102115204482953036045912P2P Transfer6004Lima26560116Plin Network P2P00327fc1134f89a44eaca4968de69885cf7d63047CC1",
    rail: "Yape",
    address: "7fc1134f89a44eaca4968de69885cf7d",
    kind: "Plin code",
    currency: "PEN",
    name: null,
  },
  {
    what: "Plin (Scotiabank), the account template before the initiation method",
    source: "https://github.com/read424/walrex-contable/blob/ec2578d02275/src/test/java/org/walrex/domain/service/EmvQrServiceTest.java",
    payload:
      "00020126560116Plin Network P2P0032e94bf92c5708496cb5c9fed3eb28203d0102115204482953036045912P2P Transfer6004Lima5802PE63041B7B",
    rail: "Yape",
    address: "e94bf92c5708496cb5c9fed3eb28203d",
    kind: "Plin code",
    currency: "PEN",
    name: null,
  },

  /* ---- Argentina: Transferencias 3.0 --------------------------------- */
  // BCRA Com. "A" 6425 and the CIMPRA bulletins: the 26-49 template is the
  // acquirer, the shop is its CUIT in tag 50.
  {
    what: "Argentina, a Mercado Pago point of sale, static",
    source: "https://www.mercadopago.com.ar/developers/es/docs/qr-code/interoperable/acceptor-flow/tests",
    payload:
      "00020101021143530016com.mercadolibre0129https://mpago.la/pos/2602959950150011273265943055204970053030325802AR5917Prueba Perfumeria6004CABA63047720",
    rail: "MercadoPago",
    address: "27326594305",
    kind: "merchant CUIT",
    currency: "ARS",
    name: "Prueba Perfumeria",
  },
  {
    // No amount in the code even though it is dynamic: the payer's wallet
    // asks Mercado Pago for it when it scans.
    what: "Argentina, a Mercado Pago order, dynamic",
    source: "https://www.mercadopago.com.ar/developers/es/reference/in-person-payments/qr-code/orders/create-order/post",
    payload:
      "00020101021243650016com.mercadolibre020130636261ba79b-e543-41c7-b71a-cec05c18e72b50120008326594305204970053030325802AR5904Test6004CABA63041094",
    rail: "MercadoPago",
    address: "32659430",
    kind: "merchant CUIT",
    currency: "ARS",
    name: "Test",
  },
  {
    what: "Argentina, another acquirer (Pagos360 through MODO)",
    source: "https://github.com/payretailers-dev/payretailers-ai-docs/blob/ec6255da0102f4ef9af649bc06a105ae94a6dd00/docs/reference/get-landing-info.md",
    payload:
      "00020101021143370012com.pagos36098113071410080399020150150011307154474325204899953030325802AR5912PAGOS ONLINE6007CORDOBA6108X5901AAN62220118153A09D5-10809813163042b6a",
    rail: "MercadoPago",
    address: "30715447432",
    kind: "merchant CUIT",
    currency: "ARS",
    name: "PAGOS ONLINE",
  },
];

describe("published payloads, scheme by scheme", () => {
  it.each(SAMPLES.map((s) => [s.what, s] as const))("%s", (_what, s) => {
    // The checksum is the proof the payload was copied, not retyped.
    expect(crcValid(s.payload)).toBe(true);
    const q = parseQr(s.payload)!;
    expect(q).not.toBeNull();
    expect(q.rail).toBe(s.rail);
    expect(q.paymentAddress).toBe(s.address);
    expect(q.addressKind).toBe(s.kind);
    expect(q.currency).toBe(s.currency);
    expect(q.confidence).toBe("verified");
    expect(q.checksumValid).toBe(true);
    expect(q.amount).toBe(s.amount);
    expect(q.userEntersAmount).toBe(s.amount === undefined);
    if (s.name) expect(q.payeeName).toBe(s.name);
    if (s.name === null) expect(q.payeeName).toBeUndefined();
    // The merchant is shown this exact code to scan.
    expect(q.payBy).toBe("scan");
    expect(q.raw).toBe(s.payload);
  });

  it("covers every corridor that claims a verified reading", () => {
    const sampled = new Set(SAMPLES.map((s) => s.rail));
    for (const c of CORRIDORS) {
      // UPI and PIX are covered in qr.test.ts, DeUna (a link) below.
      if (c.rail === "UPI" || c.rail === "PIX" || c.rail === "DeUna") continue;
      if (accountConfidence[c.rail] === "verified") expect(sampled.has(c.rail)).toBe(true);
    }
  });
});

describe("Argentina, a code that carries the shop's account", () => {
  // CIMPRA bulletin 530 prints this example wrapped and garbled, so it is
  // rebuilt here from the bulletin's own field-by-field breakdown.
  const tlv = (tag: string, value: string) => `${tag}${String(value.length).padStart(2, "0")}${value}`;
  const payload = withCrc(
    tlv("00", "01") +
      tlv("01", "11") +
      tlv("41", tlv("00", "ar.com.modo") + tlv("98", "30714100803") + tlv("99", "01")) +
      tlv("50", tlv("00", "20112223338")) +
      tlv("51", tlv("00", "0720035920000000519854")) +
      tlv("52", "9700") +
      tlv("53", "032") +
      tlv("58", "AR") +
      tlv("59", "MERCHANT-NAME"),
  );

  it("prefers the CBU or CVU in tag 51 to the CUIT in tag 50", () => {
    const q = parseQr(payload)!;
    expect(q.rail).toBe("MercadoPago");
    expect(q.paymentAddress).toBe("0720035920000000519854");
    expect(q.addressKind).toBe("CBU or CVU");
    expect(q.confidence).toBe("verified");
  });
});

describe("DeUna links (Ecuador)", () => {
  // The link each provider's reference shows a DeUna QR to encode.
  it.each([
    ["https://pagar.deuna.app/H92p/merchant?id=MD1HRSTT6176UH1", "MD1HRSTT6176UH1"], // docs.paypaga.com/pay-in-deuna-23562191e0
    ["https://pagar.deuna.app/H92p/merchant?id=MD1T2IZC1JU1QTH", "MD1T2IZC1JU1QTH"], // developer.epag.com/docs/payments/ecuador/simple-deuna/
    ["https://pagar.deuna.app/H91/merchant?id=MD1Y7HWEV", "MD1Y7HWEV"], // docs.payvalida.com/api-deuna/metodo/creacion-de-qr.md
  ])("%s", (link, handle) => {
    const q = parseQr(link)!;
    expect(q.rail).toBe("DeUna");
    expect(q.paymentAddress).toBe(handle);
    expect(q.currency).toBe("USD");
    expect(q.country).toBe("EC");
    expect(q.userEntersAmount).toBe(true);
    expect(q.confidence).toBe("verified");
    expect(q.payBy).toBe("scan");
    expect(q.raw).toBe(link);
  });

  it("falls back to the last path segment when a link has no id", () => {
    expect(parseDeuna("https://pagar.deuna.app/H92p/U2FsdGVkX19abc")!.paymentAddress).toBe("U2FsdGVkX19abc");
  });

  it("accepts only that host, over https", () => {
    for (const bad of [
      "http://pagar.deuna.app/H92p/merchant?id=MD1",
      "https://pagar.deuna.app.example.com/H92p/merchant?id=MD1",
      "https://pagar.deuna.app@example.com/H92p/merchant?id=MD1",
      "https://deuna.app/H92p/merchant?id=MD1",
      "https://pagar.deuna.app:8443/H92p/merchant?id=MD1",
      "https://pagar.deuna.app/",
      "https://example.com/?next=https://pagar.deuna.app/H92p/merchant?id=MD1",
    ]) {
      expect(parseDeuna(bad)).toBeNull();
      expect(parseQr(bad)).toBeNull();
    }
  });
});

describe("codes no scheme rule recognises", () => {
  // They still resolve, by country, so the shop's code can travel to a
  // merchant whose bank app reads it. But they are marked "convention",
  // and the app does not take an amount from them: the second one shows why.
  it("an Ecuadorian cooperative's EMVCo code is read generically", () => {
    // https://github.com/estevan-j/pana-pay/blob/71fc1ecc424c54f2476f1a048ae0ad129b7d836e/src/pages/dashboard/QRPage.tsx
    const q = parseQr(
      "0002010102113944jtNuykKu3O9+1xcCq7wntlA9BNBqkTADr60XYRiI31A=5204482953038405802EC5907BIBLIAN6007BIBLIAN6304E08A",
    )!;
    expect(q.rail).toBe("DeUna");
    expect(q.currency).toBe("USD");
    expect(q.checksumValid).toBe(true);
    expect(q.confidence).toBe("convention");
    expect(q.addressKind).toBeUndefined();
  });

  it("a Peruvian bill code writes its amount in céntimos, which nothing here could know", () => {
    // https://github.com/p2pdotme/p2pdotme-sdk/blob/3c54ad21485d/test/qr-parsers/pen.test.ts
    const q = parseQr(
      "000201010212263700028001039030220261108092106031037005204482953036045405277005802PE5924Entel Recibos PEN 277.006004Lima80550003ID10144hPTweUnB+5ptkADgff67pWVJt9L+/wKftVCCu7jnj28=90260005GLOSA0113Entel Recibos91230007FECVCTO01082026110892140005QUOTA010116304F133",
    )!;
    expect(q.rail).toBe("Yape");
    expect(q.checksumValid).toBe(true);
    expect(q.confidence).toBe("convention");
    // The bill is S/ 277.00. Read as EMVCo intends, tag 54 says 27,700.
    expect(q.amount).toBe(27700);
  });

  it("NAPAS's own first example miscounts a nested length, and is not guessed at", () => {
    // Spec section 6.3.1: the beneficiary template says 12 characters and
    // carries 13. The checksum is valid; the inner structure is not.
    const q = parseQr(
      "00020101021138570010A00000072701270006970403011200110123456780208QRIBFTTA53037045802VN6304F4E5",
    )!;
    expect(q.rail).toBe("VietQR");
    expect(q.checksumValid).toBe(true);
    expect(q.confidence).toBe("convention");
  });
});

describe("Pix, a dynamic code", () => {
  // Built by hand from the BR Code manual's layout (a dynamic code carries
  // no key: subtag 25 is where the bank app fetches the charge), not copied
  // from a published payload.
  const tlv = (tag: string, value: string) => `${tag}${String(value.length).padStart(2, "0")}${value}`;
  const payload = withCrc(
    tlv("00", "01") +
      tlv("01", "12") +
      tlv("26", tlv("00", "br.gov.bcb.pix") + tlv("25", "pix.example.com/qr/v2/abc123")) +
      tlv("52", "0000") +
      tlv("53", "986") +
      tlv("58", "BR") +
      tlv("59", "Padaria"),
  );

  it("names the payment link, and is still paid by scanning the code", () => {
    const q = parseQr(payload)!;
    expect(q.rail).toBe("PIX");
    expect(q.paymentAddress).toBe("pix.example.com/qr/v2/abc123");
    expect(q.addressKind).toBe("Pix payment link");
    expect(q.payBy).toBe("scan");
  });
});

describe("how each kind of code is paid", () => {
  it("a UPI link is paid by its address", () => {
    expect(parseQr("upi://pay?pa=shop@upi&pn=Shop")!.payBy).toBe("address");
  });

  it("an Indian EMVCo code (Bharat QR) is scanned whole, like any other", () => {
    // No rule reads Bharat QR's templates, so its identifier is a guess.
    // Rebuilding a UPI link from a guess would hand the merchant a dead
    // code; the shop's own code is what their UPI app can read.
    const tlv = (tag: string, value: string) => `${tag}${String(value.length).padStart(2, "0")}${value}`;
    const q = parseQr(
      withCrc(
        tlv("00", "01") +
          tlv("01", "11") +
          tlv("02", "4403847800202706") +
          tlv("26", tlv("00", "A000000524") + tlv("01", "shop@upi")) +
          tlv("53", "356") +
          tlv("58", "IN") +
          tlv("59", "Shop"),
      ),
    )!;
    expect(q.rail).toBe("UPI");
    expect(q.payBy).toBe("scan");
    expect(q.confidence).toBe("convention");
  });
});
