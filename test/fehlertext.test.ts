import { describe, expect, test } from 'bun:test';
import { fehlerText, istDrosselung, serverGrund } from '../fehlertext.ts';
import { verarbeite } from '../server.ts';
import type { Werkzeug } from '../typen.ts';

const imapFehler = (o: Record<string, unknown>): Error => Object.assign(new Error('Command failed'), o);

describe('fehlerText', () => {
  test('ohne Servergrund wie bisher', () => {
    expect(fehlerText(new Error('boom'))).toBe('Interner Fehler: boom');
    expect(fehlerText('kein Error')).toBe('Interner Fehler: unbekannt');
  });

  test('mit responseText und Code', () => {
    const t = fehlerText(imapFehler({ responseText: 'Mailbox does not exist', serverResponseCode: 'NONEXISTENT' }));
    expect(t).toBe('Interner Fehler: Command failed [NONEXISTENT] Mailbox does not exist');
  });

  test('nur responseText', () => {
    expect(fehlerText(imapFehler({ responseText: 'Server Unavailable' }))).toBe('Interner Fehler: Command failed Server Unavailable');
  });

  test('Drosselung: Code THROTTLED', () => {
    const t = fehlerText(imapFehler({ responseText: 'Account exceeded command or bandwidth limits.', serverResponseCode: 'THROTTLED' }), 'privat');
    expect(t).toBe('Gmail drosselt das Konto privat: [THROTTLED] Account exceeded command or bandwidth limits.. Später erneut versuchen.');
  });

  test('Drosselung: nur am Text erkannt, ETHROTTLE und Verbindungslimit', () => {
    expect(istDrosselung(imapFehler({ responseText: 'Account exceeded command or bandwidth limits' }))).toBe(true);
    expect(istDrosselung(imapFehler({ responseText: 'Too many simultaneous connections. (Failure)' }))).toBe(true);
    expect(istDrosselung(imapFehler({ code: 'ETHROTTLE' }))).toBe(true);
    expect(istDrosselung(imapFehler({ responseText: 'Mailbox does not exist', serverResponseCode: 'NONEXISTENT' }))).toBe(false);
    expect(istDrosselung(new Error('boom'))).toBe(false);
  });

  test('Maskierung: Adresse und Passwort', () => {
    const t = fehlerText(imapFehler({ responseText: 'Login robin@example.com password=geheim123 abgelehnt', serverResponseCode: 'ALERT' }));
    expect(t).not.toContain('robin@example.com');
    expect(t).not.toContain('geheim123');
    expect(t).toContain('<adresse>');
  });

  test('höchstens 300 Zeichen, auch bei Drosselung', () => {
    const lang = 'x'.repeat(2000);
    expect(fehlerText(imapFehler({ responseText: lang })).length).toBeLessThanOrEqual(300);
    expect(fehlerText(imapFehler({ responseText: lang, serverResponseCode: 'THROTTLED' }), 'privat').length).toBeLessThanOrEqual(300);
    expect(serverGrund(imapFehler({ responseText: lang })).length).toBeLessThanOrEqual(300);
  });
});

describe('verarbeite', () => {
  const def = (f: () => Promise<unknown>): Werkzeug => ({ name: 'posteingang', beschreibung: '', schema: { type: 'object', properties: { konto: { type: 'string' } } }, aufruf: f }) as Werkzeug;
  const rufe = async (w: Werkzeug, args: Record<string, unknown>): Promise<string> => {
    const r = (await verarbeite([w], { id: 1, method: 'tools/call', params: { name: 'posteingang', arguments: args } })) as { result: { isError: boolean; content: { text: string }[] } };
    expect(r.result.isError).toBe(true);
    return r.result.content[0]!.text;
  };

  test('Servergrund erreicht die Session', async () => {
    const t = await rufe(def(async () => { throw imapFehler({ responseText: 'Server Unavailable', serverResponseCode: 'UNAVAILABLE' }); }), {});
    expect(t).toContain('[UNAVAILABLE] Server Unavailable');
  });

  test('Drosselung nennt das Konto aus dem Argument', async () => {
    const t = await rufe(def(async () => { throw imapFehler({ serverResponseCode: 'THROTTLED', responseText: 'Too many commands' }); }), { konto: 'privat' });
    expect(t.startsWith('Gmail drosselt das Konto privat: ')).toBe(true);
  });
});
