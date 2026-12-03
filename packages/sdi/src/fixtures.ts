// Test helpers for the monthly invoice (imported only by *.test.ts; never bundled): a synthetic
// FatturaPA invoice (every name, VAT number, address and IBAN made up), its variations,
// and the portal's signed copy of one.

/** The supplier's IdFiscaleIVA (made up) and the monthly client's. */
export const SUPPLIER_VAT = '01234567890';
export const CLIENT_VAT = '09876543210';
export const OTHER_CLIENT_VAT = '05555555555';

export const DECLARATION = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const ROOT = '<ns2:FatturaElettronica versione="FPR12" xmlns:ns2="http://ivaservizi.agenziaentrate.gov.it/docs/xsd/fatture/v1.2">';

export interface FixtureOptions {
  progressivo?: string;
  number?: string;
  date?: string;
  description?: string;
  amount?: string;
  refDate?: string;
  dueDate?: string;
  clientVat?: string;
  clientName?: string;
  documentType?: string;
}

/** One invoice, on one line like the portal writes it (the synthetic fixture: September for 1000.00, dated 2026-10-05). */
export function invoiceXml(o: FixtureOptions = {}): string {
  const amount = o.amount ?? '1000.00';
  return (
    `${DECLARATION}${ROOT}<FatturaElettronicaHeader><DatiTrasmissione><IdTrasmittente><IdPaese>IT</IdPaese><IdCodice>RSSMRA80A01F205X</IdCodice></IdTrasmittente>` +
    `<ProgressivoInvio>${o.progressivo ?? 'Ab3dE'}</ProgressivoInvio><FormatoTrasmissione>FPR12</FormatoTrasmissione><CodiceDestinatario>ABC1234</CodiceDestinatario></DatiTrasmissione>` +
    `<CedentePrestatore><DatiAnagrafici><IdFiscaleIVA><IdPaese>IT</IdPaese><IdCodice>${SUPPLIER_VAT}</IdCodice></IdFiscaleIVA><CodiceFiscale>RSSMRA80A01F205X</CodiceFiscale><Anagrafica><Denominazione>ESEMPIO DI ROSSI MARIO</Denominazione></Anagrafica><RegimeFiscale>RF19</RegimeFiscale></DatiAnagrafici>` +
    `<Sede><Indirizzo>VIA ESEMPIO</Indirizzo><NumeroCivico>1</NumeroCivico><CAP>20100</CAP><Comune>MILANO</Comune><Provincia>MI</Provincia><Nazione>IT</Nazione></Sede></CedentePrestatore>` +
    `<CessionarioCommittente><DatiAnagrafici><IdFiscaleIVA><IdPaese>IT</IdPaese><IdCodice>${o.clientVat ?? CLIENT_VAT}</IdCodice></IdFiscaleIVA><CodiceFiscale>${o.clientVat ?? CLIENT_VAT}</CodiceFiscale><Anagrafica><Denominazione>${o.clientName ?? 'CLIENTE ESEMPIO SRL'}</Denominazione></Anagrafica></DatiAnagrafici>` +
    `<Sede><Indirizzo>VIA PROVA</Indirizzo><NumeroCivico>2</NumeroCivico><CAP>20121</CAP><Comune>MILANO</Comune><Provincia>MI</Provincia><Nazione>IT</Nazione></Sede></CessionarioCommittente></FatturaElettronicaHeader>` +
    `<FatturaElettronicaBody><DatiGenerali><DatiGeneraliDocumento><TipoDocumento>${o.documentType ?? 'TD01'}</TipoDocumento><Divisa>EUR</Divisa><Data>${o.date ?? '2026-10-05'}</Data><Numero>${o.number ?? '11/2026'}</Numero>` +
    `<DatiBollo><BolloVirtuale>SI</BolloVirtuale><ImportoBollo>2.00</ImportoBollo></DatiBollo><ImportoTotaleDocumento>${amount}</ImportoTotaleDocumento>` +
    `<Causale>L. 190/2014 Regime Forfettario - Non soggetto ad IVA e a ritenuta a titolo di acconto. Imposta di bollo da 2 euro assolto sull'originale per importi maggiori di euro 77,47</Causale></DatiGeneraliDocumento></DatiGenerali>` +
    `<DatiBeniServizi><DettaglioLinee><NumeroLinea>1</NumeroLinea><Descrizione>${o.description ?? 'Consulenza informatica per il mese di Settembre'}</Descrizione><Quantita>1.00</Quantita><PrezzoUnitario>${amount}</PrezzoUnitario><PrezzoTotale>${amount}</PrezzoTotale><AliquotaIVA>0.00</AliquotaIVA><Natura>N2.2</Natura></DettaglioLinee>` +
    `<DatiRiepilogo><AliquotaIVA>0.00</AliquotaIVA><Natura>N2.2</Natura><ImponibileImporto>${amount}</ImponibileImporto><Imposta>0.00</Imposta></DatiRiepilogo></DatiBeniServizi>` +
    `<DatiPagamento><CondizioniPagamento>TP02</CondizioniPagamento><DettaglioPagamento><ModalitaPagamento>MP05</ModalitaPagamento><DataRiferimentoTerminiPagamento>${o.refDate ?? '2026-10-05'}</DataRiferimentoTerminiPagamento><GiorniTerminiPagamento>30</GiorniTerminiPagamento>` +
    `<DataScadenzaPagamento>${o.dueDate ?? '2026-10-31'}</DataScadenzaPagamento><ImportoPagamento>${amount}</ImportoPagamento><IBAN>IT60X0542811101000000123456</IBAN></DettaglioPagamento></DatiPagamento></FatturaElettronicaBody></ns2:FatturaElettronica>`
  );
}

/** The portal's signed copy: the same file with a <ds:Signature> before the root's end tag, and its own declaration. */
export function signedCopy(xml: string, declaration = '<?xml version="1.0" encoding="UTF-8"?>'): string {
  const signature =
    '<ds:Signature xmlns:ds="http://www.w3.org/2000/09/xmldsig#" Id="Signature1"><ds:SignedInfo><ds:CanonicalizationMethod Algorithm="http://www.w3.org/TR/2001/REC-xml-c14n-20010315"/>' +
    '<ds:Reference URI=""><ds:DigestValue>c2lnbmF0dXJl</ds:DigestValue></ds:Reference></ds:SignedInfo><ds:SignatureValue>QUJDREVG\nR0hJSktM</ds:SignatureValue>' +
    '<ds:KeyInfo><ds:X509Data><ds:X509Certificate>TUlJQ0VydGlmaWNhdGU=</ds:X509Certificate></ds:X509Data></ds:KeyInfo></ds:Signature>';
  const end = '</ns2:FatturaElettronica>';
  return xml.replace(DECLARATION, declaration).replace(end, `${signature}${end}`);
}
