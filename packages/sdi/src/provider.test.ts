// The boundary's own helpers (./provider.ts): the intermediary's words cleaned of every form of its
// credentials, whatever module it is.

import { describe, expect, it } from 'vitest';
import { SdiProviderError, credentialSecrets, guardedClient, withoutCredentials, type SdiInvoice, type SdiProvider } from './provider.js';
import { FAKE_CREDENTIALS, FakeProvider, OTHER_CREDENTIALS } from './testing.js';

const basic = Buffer.from(`${FAKE_CREDENTIALS.clientId}:${FAKE_CREDENTIALS.clientSecret}`, 'utf8').toString('base64');

describe('credentialSecrets: the values and the module\'s wire forms', () => {
  it("each value, then the module's forms; none without credentials; a module whose wireSecrets throws still gives the values", () => {
    const fake = new FakeProvider();
    expect(credentialSecrets(fake, () => FAKE_CREDENTIALS)()).toEqual([FAKE_CREDENTIALS.clientId, FAKE_CREDENTIALS.clientSecret, basic]);
    expect(credentialSecrets(fake, () => null)()).toBeNull();
    expect(credentialSecrets({}, () => FAKE_CREDENTIALS)()).toEqual([FAKE_CREDENTIALS.clientId, FAKE_CREDENTIALS.clientSecret]);
    const broken = {
      wireSecrets: (): string[] => {
        throw new Error('broken');
      },
    };
    expect(credentialSecrets(broken, () => FAKE_CREDENTIALS)()).toEqual([FAKE_CREDENTIALS.clientId, FAKE_CREDENTIALS.clientSecret]);
  });

  it('is read at each use: credentials stored meanwhile are the ones taken out', () => {
    let values: Readonly<Record<string, string>> | null = null;
    const secrets = credentialSecrets(new FakeProvider(), () => values);
    expect(secrets()).toBeNull();
    values = FAKE_CREDENTIALS;
    expect(secrets()).toContain(basic);
  });
});

describe('withoutCredentials', () => {
  const secrets = [FAKE_CREDENTIALS.clientId!, FAKE_CREDENTIALS.clientSecret!, basic];

  it('each form replaced by "…", whatever the case, the longest first; the rest kept', () => {
    expect(withoutCredentials(`Authorization: Basic ${basic} (client ${FAKE_CREDENTIALS.clientId!.toUpperCase()})`, secrets)).toBe('Authorization: Basic … (client …)');
    expect(withoutCredentials(`secret=${FAKE_CREDENTIALS.clientSecret}`, secrets)).toBe('secret=…');
    expect(withoutCredentials('Il file XML non è valido', secrets)).toBe('Il file XML non è valido');
    expect(withoutCredentials(null, secrets)).toBeNull();
    expect(withoutCredentials('text', null)).toBe('text');
  });

  it('a short value only as a whole word, never out of a longer number or word', () => {
    expect(withoutCredentials('id 2026, fattura del 2026-10-31', ['2026'])).toBe('id …, fattura del …-10-31');
    expect(withoutCredentials('anno 20261', ['2026'])).toBe('anno 20261');
    expect(withoutCredentials('', ['2026'])).toBe('');
    // An empty value is no secret: nothing replaced.
    expect(withoutCredentials('abc', [''])).toBe('abc');
  });
});

describe('guardedClient: answers and errors without the credentials in their words', () => {
  const echoed = `Header Basic ${basic}, client_id ${FAKE_CREDENTIALS.clientId}`;
  const invoice: SdiInvoice = {
    id: 'x-1',
    direction: 'outgoing',
    fiscalId: '01234567890',
    documentNumber: '12/2026',
    issueDate: '2026-10-31',
    sdiStatus: 'ERROR',
    failed: false,
    sdiId: '1',
    sdiFileName: null,
    sdiMessage: `00305 ${echoed}`,
    sdiAt: null,
    remoteMessage: echoed,
  };
  const client: SdiProvider = {
    environment: 'SANDBOX',
    isSetUp: () => true,
    check: async () => {
      throw new SdiProviderError('refused', 400, null, `check: ${echoed}`, echoed);
    },
    send: async () => invoice,
    get: async () => invoice,
    find: async () => [invoice, invoice],
    transmittedXml: async () => ({ xml: Buffer.from(echoed) }),
  };
  const guarded = guardedClient(client, credentialSecrets(new FakeProvider(), () => FAKE_CREDENTIALS));

  it("sdiMessage and remoteMessage of each answer; an error's message and remoteMessage, its kind and status kept", async () => {
    for (const inv of [await guarded.send(Buffer.from('x')), await guarded.get('x-1'), ...(await guarded.find({ fiscalId: '01234567890', number: '12/2026' }))]) {
      expect(inv.sdiMessage).toBe('00305 Header Basic …, client_id …');
      expect(inv.remoteMessage).toBe('Header Basic …, client_id …');
    }
    const err = await guarded.check().then(
      () => null,
      (e: unknown) => e as SdiProviderError,
    );
    expect(err).toBeInstanceOf(SdiProviderError);
    expect([err!.kind, err!.status, err!.message, err!.remoteMessage]).toEqual(['refused', 400, 'check: Header Basic …, client_id …', 'Header Basic …, client_id …']);
    // The transmitted file is the invoice's own bytes: never rewritten.
    expect((await guarded.transmittedXml('x-1')).xml.toString()).toBe(echoed);
  });
});

describe('a secret cut through, credentials changed during a call', () => {
  const secret = FAKE_CREDENTIALS.clientSecret!;

  it("a text ending with a secret's first 8 or more characters (before a final … too) loses them; fewer than 8 stay; a whole secret anywhere still goes", () => {
    const secrets = [FAKE_CREDENTIALS.clientId!, secret, basic];
    expect(withoutCredentials(`Errore: ${secret.slice(0, 12)}`, secrets)).toBe('Errore: …');
    expect(withoutCredentials(`Errore: ${basic.slice(0, 30)}…`, secrets)).toBe('Errore: …');
    expect(withoutCredentials(`Errore: ${basic.slice(0, 30)}...`, secrets)).toBe('Errore: …');
    expect(withoutCredentials(`Errore: ${secret.slice(0, 7)}`, secrets)).toBe(`Errore: ${secret.slice(0, 7)}`);
    expect(withoutCredentials(`a ${secret} b ${basic.slice(0, 9)}`, secrets)).toBe('a … b …');
    // A secret under 16 characters (the fake client id): its piece goes only at the very end.
    const id = FAKE_CREDENTIALS.clientId!;
    expect(id.length).toBeLessThan(16);
    expect(withoutCredentials(`${id.slice(0, 10)} e altro`, secrets)).toBe(`${id.slice(0, 10)} e altro`);
    expect(withoutCredentials(`client ${id.slice(0, 10)}`, secrets)).toBe('client …');
  });

  it('a piece of a long secret goes wherever it is, whatever follows it (a quote the intermediary cut itself)', () => {
    const secrets = [FAKE_CREDENTIALS.clientId!, secret, basic];
    expect(secret.length).toBeGreaterThanOrEqual(16);
    for (const tail of [' …', '…"', '...)', '.', ' [...]', ' (troncato)', '…" ricevuto.', ', riprovare']) {
      // An ellipsis right after the piece is the cut's own: one "…" stands for both.
      const kept = tail.replace(/^(?:…|\.\.\.)/, '');
      expect(withoutCredentials(`Header non valido "Basic ${basic.slice(0, 30)}${tail}`, secrets), tail).toBe(`Header non valido "Basic …${kept}`);
      expect(withoutCredentials(`chiave ${secret.slice(0, 12)}${tail}`, secrets), tail).toBe(`chiave …${kept}`);
    }
    // Not only a first part: any 8 or more characters of it, in any case.
    expect(withoutCredentials(`chiave ${secret.slice(5, 17).toUpperCase()} scaduta`, secrets)).toBe('chiave … scaduta');
    expect(withoutCredentials(`a ${basic.slice(4, 30)} b ${basic.slice(10, 20)} c`, secrets)).toBe('a … b … c');
    // Fewer than 8 characters of it are just text.
    expect(withoutCredentials(`chiave ${secret.slice(3, 10)} scaduta`, secrets)).toBe(`chiave ${secret.slice(3, 10)} scaduta`);
  });

  it("an 'İ' before a piece (it lowercases to two code units) shifts nothing: the piece goes whole, the words after it stay", () => {
    const secrets = [FAKE_CREDENTIALS.clientId!, secret, basic];
    const turkish = 'Cessionario İSTANBUL TİCARET (İİİİİİİİİİİİ)';
    expect(withoutCredentials(`${turkish}: chiave "${secret.slice(0, 16)}..." non valida, riprovare.`, secrets)).toBe(`${turkish}: chiave "…" non valida, riprovare.`);
    expect(withoutCredentials(`${turkish}: "Basic ${basic.slice(0, 20)}`, secrets)).toBe(`${turkish}: "Basic …`);
    expect(withoutCredentials(`${turkish}: client ${FAKE_CREDENTIALS.clientId!.slice(0, 9)}`, secrets)).toBe(`${turkish}: client …`);
  });

  it('credentials a login replaced, and those of a logout, are still taken out by the same client', () => {
    let values: Readonly<Record<string, string>> | null = FAKE_CREDENTIALS;
    const secrets = credentialSecrets(new FakeProvider(), () => values);
    expect(secrets()).toContain(basic);
    values = OTHER_CREDENTIALS;
    const both = secrets();
    expect(both).toContain(basic);
    expect(both).toContain(OTHER_CREDENTIALS.clientId);
    expect(withoutCredentials(`Credenziale ${FAKE_CREDENTIALS.clientId} non abilitata`, both)).toBe('Credenziale … non abilitata');
    values = null;
    expect(secrets()).toEqual(both);
  });

  it('guardedClient takes out the credentials read before the call as well as after: a logout or a login while it waits', async () => {
    const echo = `Header Basic ${basic}; client_id ${FAKE_CREDENTIALS.clientId}`;
    for (const after of [null, OTHER_CREDENTIALS] as const) {
      let values: Readonly<Record<string, string>> | null = FAKE_CREDENTIALS;
      const client: SdiProvider = {
        environment: 'PRODUCTION',
        isSetUp: () => true,
        check: async () => undefined,
        send: async () => {
          // The credentials file changes while the call waits; the answer quotes the ones it carried.
          values = after;
          throw new SdiProviderError('refused', 400, null, 'send: HTTP 400', echo);
        },
        get: async () => {
          values = after;
          return { id: '1', direction: 'outgoing', fiscalId: null, documentNumber: null, issueDate: null, sdiStatus: 'ERROR', failed: false, sdiId: '1', sdiFileName: null, sdiMessage: echo, sdiAt: null, remoteMessage: echo };
        },
        find: async () => [],
        transmittedXml: async () => ({ xml: Buffer.alloc(0) }),
      };
      const guarded = guardedClient(client, credentialSecrets(new FakeProvider(), () => values));
      const err = await guarded.send(Buffer.from('x')).then(
        () => null,
        (e: unknown) => e as SdiProviderError,
      );
      expect(err?.remoteMessage, String(after)).toBe('Header Basic …; client_id …');
      values = FAKE_CREDENTIALS;
      const inv = await guarded.get('1');
      expect([inv.sdiMessage, inv.remoteMessage], String(after)).toEqual(['Header Basic …; client_id …', 'Header Basic …; client_id …']);
    }
  });

  it('secrets that throw: the call still goes, its words as they are (nothing known to take out)', async () => {
    const client: SdiProvider = {
      environment: 'SANDBOX',
      isSetUp: () => true,
      check: async () => undefined,
      send: async () => {
        throw new SdiProviderError('refused', 400, null, 'send: HTTP 400', 'parole');
      },
      get: async () => {
        throw new Error('unused');
      },
      find: async () => [],
      transmittedXml: async () => ({ xml: Buffer.alloc(0) }),
    };
    const guarded = guardedClient(client, () => {
      throw new Error('unreadable file');
    });
    const err = await guarded.send(Buffer.from('x')).then(
      () => null,
      (e: unknown) => e as SdiProviderError,
    );
    expect([err?.kind, err?.remoteMessage]).toEqual(['refused', 'parole']);
    expect(await guarded.find({ fiscalId: '01234567890', number: '1/2026' })).toEqual([]);
  });
});
