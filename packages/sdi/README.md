# @olopad/sdi

Send Italian e-invoices (FatturaPA) to SdI, the Agenzia delle Entrate's Sistema di Interscambio,
through an accredited intermediary, without ever sending one twice.

- **A provider interface** (`SdiProvider`): send, read one transmission, find earlier sends of an
  invoice number, read back the file the intermediary transmitted. Errors say whether nothing was
  sent (`refused`, `auth`, `not_found`) or whether it may have been (`uncertain`).
- **A client for [Fattura Elettronica API](https://fattura-elettronica-api.it/)** (REST API 2.0,
  test and production endpoints), used in production.
- **A FatturaPA reader** (FPR12 and FPA12; signed copies too) and **a content check**: was the file
  the intermediary transmitted (raw, with `ds:Signature`, or `.p7m`) the same invoice as yours?
- **The earlier-send lookup**: which of the intermediary's transmissions may be this invoice
  already, with several companies on one account kept apart by their VAT number.
- **A fake intermediary** for your tests (`@olopad/sdi/testing`), including the failures that
  matter: an answer lost after the invoice was taken, a list that lags behind a send.

Node 20 or later, ESM only. Credentials stay with your application: nothing here reads the
environment or a file.

## Install

```bash
npm install @olopad/sdi
```

## Send an invoice

```ts
import { fatturaElettronicaApi, guardedClient, credentialSecrets, SdiProviderError } from '@olopad/sdi';

// Your credentials for one environment: the client_id and client_secret of a credential made in
// the reserved area ("scheda personale"). Test and production credentials are separate.
const credentials = () => ({ clientId: process.env.FEA_CLIENT_ID!, clientSecret: process.env.FEA_CLIENT_SECRET! });

// guardedClient keeps the credentials out of every word the intermediary sends back.
const sdi = guardedClient(
  fatturaElettronicaApi.client('SANDBOX', credentials), // 'PRODUCTION' for real sends
  credentialSecrets(fatturaElettronicaApi, credentials),
);

const xml = new TextEncoder().encode(fatturaPaXml); // the FatturaPA file, unsigned (signing is optional for B2B)
let sent;
try {
  sent = await sdi.send(xml);
  // sent.id: the intermediary's id; keep it with your invoice. sent.sdiStatus: 'SENT', 'BOOKED'…
} catch (err) {
  if (err instanceof SdiProviderError && err.kind === 'uncertain') {
    // It may have been sent: never send again before looking for it (below).
  }
  throw err;
}

// Later: SdI's answer.
const now = await sdi.get(sent.id); // sdiStatus: DELIVERED, NOT_DELIVERED (issued all the same), ERROR (SdI's scarto)…
```

On the test endpoint, the supplier (`CedentePrestatore`) must be one of the account's companies,
with "Attivo per i test" ticked; otherwise the send is refused with "Cedente … non abilitato in
ambiente di test".

## Never send twice

A send whose answer is lost (a timeout, a dropped connection, a 5xx) may still have reached SdI.
Sending again then gets SdI's duplicate refusal (00404) at best, and two invoices at the client at
worst. Before any send of an invoice that may have been sent before:

1. **Record that you are about to send**, durably, before the request (a row in your database).
2. **Send once.** Never retry a send automatically; `send()` doesn't either.
3. **When the outcome is unknown** (`uncertain`, or a record from step 1 with no answer), look it
   up instead of sending:

```ts
import { earlierSends, isIdentified, sameInvoiceContent, transmittedInvoice, parseInvoice } from '@olopad/sdi';

const mine = parseInvoice(fatturaPaXml).invoice;
const fiscalId = mine.supplier.vat; // 11 digits
const listed = await sdi.find({ fiscalId, number: mine.number });
for (const candidate of earlierSends(listed, { fiscalId, number: mine.number, date: mine.date })) {
  const { xml, environment } = await sdi.transmittedXml(candidate.id);
  if (environment && environment !== sdi.environment) {
    // Marked as the other environment's: maybe a test send of this invoice. Stop and check by hand.
  }
  const theirs = xml.length ? transmittedInvoice(Buffer.from(xml)) : null;
  if (theirs && sameInvoiceContent(theirs.parsed.invoice, mine)) {
    // It was sent: adopt candidate.id, don't send.
  } else if (!theirs && isIdentified(candidate)) {
    // Listed with this number and date but its file can't be read back: don't send; check by hand.
  }
}
// Nothing listed for an hour after your last send: it may be safe to send again. Have a person decide.
```

The intermediary may rewrite `DatiTrasmissione` (its own transmitter id and `ProgressivoInvio`),
which is why candidates are compared by their content (`sameInvoiceContent`: document type,
number, date, total, both parties' tax ids, every line's description and total), not byte for byte.

## Another intermediary

Implement `SdiProviderModule` (see `src/provider.ts` for what each call must guarantee) in its own
module, test it against its documented wire format, and pass its client wherever you used
`fatturaElettronicaApi.client(…)`. The rest of your code doesn't change.

## Tests with the fake intermediary

```ts
import { FakeProvider, FAKE_CREDENTIALS, fakeError } from '@olopad/sdi/testing';

const fake = new FakeProvider();
const sdi = fake.client('SANDBOX', () => FAKE_CREDENTIALS);
fake.loseSends(1); // the next send takes the invoice and loses the answer
fake.fail('find', fakeError('unavailable')); // the next lookup fails
```

## License

MIT
