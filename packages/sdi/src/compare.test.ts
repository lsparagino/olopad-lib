// The invoice the intermediary transmitted against the one that was sent: the
// XML out of every form the intermediary may give it back in (raw, with a ds:Signature, a p7m, its
// CMS content in BER chunks, base64, PEM, JSON), the same-invoice comparison the sender adopts an
// earlier send by, and what the intermediary changed, by element names only. Synthetic invoices.

import { describe, expect, it } from 'vitest';
import { parseInvoice } from './fatturapa.js';
import { invoiceXml, signedCopy } from './fixtures.js';
import { addedIssuerElements, cmsContent, contentDifferences, datiTrasmissioneDiff, elementSpan, outsideDiff, sameInvoiceContent, transmittedContent, transmittedInvoice } from './compare.js';
import { chunkedP7mOf, providerRewrite, p7mOf } from './testing.js';

const SENT = invoiceXml({ number: '12/2026', date: '2026-10-31' });
const REWRITTEN = providerRewrite(SENT);

describe('the transmitted XML (./compare.ts)', () => {
  it('raw XML as it is; a ds:Signature taken off; a p7m cut between its XML declaration and the root end tag; base64, PEM and JSON wrappers opened', () => {
    expect(transmittedContent(Buffer.from(REWRITTEN))).toEqual({ xml: REWRITTEN, signature: null });
    const signed = transmittedContent(Buffer.from(signedCopy(REWRITTEN)));
    expect(signed?.signature).toBe('ds');
    expect(signed?.xml).not.toContain('ds:Signature');
    expect(parseInvoice(signed!.xml).invoice.number).toBe('12/2026');
    const p7m = p7mOf(REWRITTEN);
    expect(transmittedContent(p7m)).toEqual({ xml: REWRITTEN, signature: 'p7m' });
    expect(transmittedContent(Buffer.from(p7m.toString('base64')))).toEqual({ xml: REWRITTEN, signature: 'p7m' });
    const pem = `-----BEGIN PKCS7-----\n${p7m.toString('base64').replace(/(.{64})/g, '$1\n')}\n-----END PKCS7-----\n`;
    expect(transmittedContent(Buffer.from(pem))).toEqual({ xml: REWRITTEN, signature: 'p7m' });
    expect(transmittedContent(Buffer.from(JSON.stringify({ success: true, data: REWRITTEN })))).toEqual({ xml: REWRITTEN, signature: null });
    // A signed file in a p7m: both taken off, the envelope named.
    expect(transmittedContent(p7mOf(signedCopy(REWRITTEN)))?.signature).toBe('p7m');
  });

  it('a p7m whose content BER splits in chunks (as CAdES envelopes often are): its CMS content, chunks joined, definite or indefinite lengths', () => {
    // Cut in 1000 bytes, even inside a character: as it sits in the envelope, the XML is broken.
    const accented = REWRITTEN.replace('Consulenza', 'Consulenza è'.repeat(200));
    for (const p7m of [chunkedP7mOf(REWRITTEN), chunkedP7mOf(REWRITTEN, { definite: true }), chunkedP7mOf(accented, { chunk: 333 }), chunkedP7mOf(signedCopy(REWRITTEN))]) {
      const read = transmittedContent(p7m);
      expect(read?.signature).toBe('p7m');
      expect(read?.xml).not.toContain('ds:Signature');
    }
    expect(transmittedContent(chunkedP7mOf(REWRITTEN))).toEqual({ xml: REWRITTEN, signature: 'p7m' });
    expect(transmittedContent(chunkedP7mOf(accented, { chunk: 333 }))?.xml).toBe(accented);
    expect(cmsContent(chunkedP7mOf(REWRITTEN, { definite: true }))?.toString('utf8')).toBe(REWRITTEN);
    // In one piece (DER), and in base64: the same.
    expect(transmittedContent(chunkedP7mOf(REWRITTEN, { chunk: 100_000, definite: true }))).toEqual({ xml: REWRITTEN, signature: 'p7m' });
    expect(transmittedContent(Buffer.from(chunkedP7mOf(REWRITTEN).toString('base64')))).toEqual({ xml: REWRITTEN, signature: 'p7m' });
    // The same invoice as the one sent, whatever the envelope.
    expect(sameInvoiceContent(parseInvoice(SENT).invoice, transmittedInvoice(chunkedP7mOf(REWRITTEN))!.parsed.invoice)).toBe(true);
    // Not CMS (the envelope p7mOf makes): the XML as it sits in it, as before.
    expect(cmsContent(p7mOf(REWRITTEN))).toBeNull();
    // A CMS envelope cut short, or one whose content isn't an invoice: nothing, and never a throw.
    const p7m = chunkedP7mOf(REWRITTEN);
    expect(cmsContent(p7m.subarray(0, p7m.length - 40))).toBeNull();
    expect(transmittedContent(p7m.subarray(0, 900))).toBeNull();
    expect(transmittedInvoice(chunkedP7mOf('<?xml version="1.0"?><x/>'))).toBeNull();
    expect(cmsContent(Buffer.from([0x30, 0x84, 0xff, 0xff, 0xff, 0xff, 0x06]))).toBeNull();
  });

  it("what can't be read is null: nothing, garbage, a p7m without its end tag, not UTF-8, an invoice the parser refuses", () => {
    expect(transmittedContent(Buffer.alloc(0))).toBeNull();
    expect(transmittedContent(Buffer.from([0x30, 0x82, 0x01, 0x00, 0xff]))).toBeNull();
    expect(transmittedContent(Buffer.concat([Buffer.from([0x30, 0x80]), Buffer.from(REWRITTEN.slice(0, -30))]))).toBeNull();
    expect(transmittedContent(Buffer.concat([Buffer.from('<?xml version="1.0"?><a>'), Buffer.from([0xc3, 0x28]), Buffer.from('</a>')]))).toBeNull();
    expect(transmittedContent(Buffer.from(JSON.stringify({ data: { id: 'x' } })))).toBeNull();
    expect(transmittedInvoice(Buffer.from('<?xml version="1.0"?><x/>'))).toBeNull();
    expect(transmittedInvoice(Buffer.from(REWRITTEN))?.parsed.invoice.progressivo).toBe('FK00001');
  });
});

describe('the same invoice', () => {
  it('whatever the intermediary did to its transmission data and signature, it is the same invoice; amounts to the cent', () => {
    const sent = parseInvoice(SENT).invoice;
    expect(sameInvoiceContent(sent, parseInvoice(REWRITTEN).invoice)).toBe(true);
    expect(sameInvoiceContent(sent, transmittedInvoice(p7mOf(signedCopy(REWRITTEN)))!.parsed.invoice)).toBe(true);
    expect(sameInvoiceContent(sent, parseInvoice(REWRITTEN.replaceAll('<PrezzoTotale>1000.00<', '<PrezzoTotale>1000.0000<')).invoice)).toBe(true);
  });

  it('another number, date, amount, client, line or document type is another invoice: the fields that differ, by name', () => {
    const sent = parseInvoice(SENT).invoice;
    const other = (o: Parameters<typeof invoiceXml>[0]) => parseInvoice(invoiceXml({ number: '12/2026', date: '2026-10-31', ...o })).invoice;
    expect(contentDifferences(sent, other({ number: '13/2026' }))).toEqual(['Numero']);
    expect(contentDifferences(sent, other({ date: '2026-10-30' }))).toEqual(['Data']);
    expect(contentDifferences(sent, other({ amount: '1500.00' }))).toEqual(['ImportoTotaleDocumento', 'PrezzoTotale']);
    expect(contentDifferences(sent, other({ clientVat: '05555555555' }))).toEqual(['CessionarioCommittente IdFiscaleIVA', 'CessionarioCommittente CodiceFiscale']);
    expect(contentDifferences(sent, other({ description: 'Formazione' }))).toEqual(['Descrizione']);
    expect(contentDifferences(sent, other({ documentType: 'TD04' }))).toEqual(['TipoDocumento']);
    expect(sameInvoiceContent(sent, other({ amount: '1500.00' }))).toBe(false);
  });
});

describe('what the intermediary changed (element names only)', () => {
  it('DatiTrasmissione element by element: unchanged, changed, added, removed', () => {
    const sent = parseInvoice(SENT);
    expect(datiTrasmissioneDiff(sent, parseInvoice(SENT))).toEqual({
      IdTrasmittente: 'unchanged',
      ProgressivoInvio: 'unchanged',
      FormatoTrasmissione: 'unchanged',
      CodiceDestinatario: 'unchanged',
      PECDestinatario: 'unchanged',
      ContattiTrasmittente: 'unchanged',
    });
    const withContacts = REWRITTEN.replace('</CodiceDestinatario>', '</CodiceDestinatario><ContattiTrasmittente><Email>x@intermediary.example</Email></ContattiTrasmittente>').replace('<CodiceDestinatario>ABC1234<', '<CodiceDestinatario>0000000<');
    expect(datiTrasmissioneDiff(sent, parseInvoice(withContacts))).toEqual({
      IdTrasmittente: 'changed',
      ProgressivoInvio: 'changed',
      FormatoTrasmissione: 'unchanged',
      CodiceDestinatario: 'changed',
      PECDestinatario: 'unchanged',
      ContattiTrasmittente: 'added',
    });
  });

  it('outside DatiTrasmissione: nothing for the rewrite and a signature; the names of what changed, was added or removed; the root\'s attributes but its namespaces', () => {
    const sent = parseInvoice(SENT);
    expect(outsideDiff(sent, parseInvoice(REWRITTEN))).toEqual([]);
    expect(outsideDiff(sent, transmittedInvoice(Buffer.from(signedCopy(REWRITTEN)))!.parsed)).toEqual([]);
    const changed = REWRITTEN.replace('<Natura>N2.2</Natura>', '<Natura>N2.1</Natura>').replace('<RegimeFiscale>RF19</RegimeFiscale>', '<RegimeFiscale>RF01</RegimeFiscale>').replace(/<DatiBollo>.*?<\/DatiBollo>/, '');
    expect(outsideDiff(sent, parseInvoice(changed))).toEqual(['RegimeFiscale', 'DatiBollo', 'BolloVirtuale', 'ImportoBollo', 'Natura']);
    const issued = REWRITTEN.replace('</CessionarioCommittente>', '</CessionarioCommittente><SoggettoEmittente>TZ</SoggettoEmittente>');
    expect(outsideDiff(sent, parseInvoice(issued))).toEqual(['SoggettoEmittente']);
    expect(addedIssuerElements(sent, parseInvoice(issued))).toEqual(['SoggettoEmittente']);
    expect(addedIssuerElements(sent, parseInvoice(REWRITTEN))).toEqual([]);
    const attribute = REWRITTEN.replace('versione="FPR12"', 'versione="FPR12" SistemaEmittente="Intermediario"').replace('xmlns:ns2=', 'xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:ns2=');
    expect(outsideDiff(sent, parseInvoice(attribute))).toEqual(['FatturaElettronica@SistemaEmittente']);
  });

  it("an element's whole span, from its start tag to its end tag", () => {
    const doc = parseInvoice(SENT).doc;
    const code = doc.elements.find((e) => e.path.endsWith('/CodiceDestinatario'))!;
    const span = elementSpan(doc, code);
    expect(SENT.slice(span.start, span.end)).toBe('<CodiceDestinatario>ABC1234</CodiceDestinatario>');
  });
});
