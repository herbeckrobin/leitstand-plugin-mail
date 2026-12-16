import { describe, expect, test } from 'bun:test';
import PostalMime from 'postal-mime';
import type { ImapLike, ImapNachricht, ImapSuche } from '../imap.ts';
import { kuerzeOriginal, zitatAnwenden, ersetzeText, type Original } from '../bau.ts';
import { baueKonten } from '../konten.ts';
import { lokaleWerkzeuge, verarbeite } from '../server.ts';
import { mailWerkzeuge } from '../werkzeuge.ts';

// A-2696: zitat "voll" | "ohne" | Liste von Teiltexten in antwort_entwurf und entwurf_aendern.
// Das Passwort steht im Original, es darf nach "ohne" und nach dem Kürzen nirgends mehr auftauchen: nicht im Entwurf
// (Text, HTML, Rohdaten), nicht in der Antwort des Werkzeugs, nicht im Fehlertext.

const GEHEIM = 'Pa55w0rt-Zebra-4711';
const LINK = 'https://send.example.test/#/send/abc123';

const ORIGINAL_ROH = [
  'From: Kunde <kunde@example.test>',
  'To: robin@example.test',
  'Subject: Zugang',
  'Message-ID: <orig@example.test>',
  'References: <alt@example.test>',
  'Date: Fri, 20 Nov 2026 10:00:00 +0000',
  'MIME-Version: 1.0',
  'Content-Type: text/plain; charset=utf-8',
  '',
  'Hallo Robin,',
  `der Link: ${LINK}`,
  `Passwort: ${GEHEIM}`,
  'Danke und Grüße',
  '',
].join('\r\n');

const ORIGINAL_HTML_ROH = [
  'From: Kunde <kunde@example.test>',
  'To: robin@example.test',
  'Subject: Zugang',
  'Message-ID: <orig@example.test>',
  'Date: Fri, 20 Nov 2026 10:00:00 +0000',
  'MIME-Version: 1.0',
  'Content-Type: multipart/alternative; boundary=b',
  '',
  '--b',
  'Content-Type: text/plain; charset=utf-8',
  '',
  'Hallo Robin,',
  'Danke und Grüße',
  '--b',
  'Content-Type: text/html; charset=utf-8',
  '',
  `<div>Hallo Robin,<br>Passwort: ${GEHEIM}<br>Danke und Grüße</div>`,
  '--b--',
  '',
].join('\r\n');

class Doppel implements ImapLike {
  usable = true;
  angehaengt: { pfad: string; roh: string; flags: string[] }[] = [];
  quellen = new Map<number, { roh: Buffer; flags: string[]; betreff: string }>();
  async connect() {}
  async logout() {
    this.usable = false;
  }
  async list() {
    return [{ path: 'INBOX' }, { path: 'Drafts', specialUse: '\\Drafts' }, { path: 'Trash', specialUse: '\\Trash' }];
  }
  async status() {
    return { uidNext: 20, uidValidity: 1 };
  }
  async getMailboxLock() {
    return { release() {} };
  }
  async search(_q: ImapSuche) {
    return [...this.quellen.keys()];
  }
  async *fetch(): AsyncIterable<ImapNachricht> {}
  async fetchOne(uid: string): Promise<ImapNachricht | false> {
    const q = this.quellen.get(Number(uid));
    if (!q) return false;
    return { uid: Number(uid), envelope: { subject: q.betreff, from: [{ address: 'kunde@example.test' }] }, flags: new Set(q.flags), source: q.roh };
  }
  async append(pfad: string, inhalt: Buffer, flags: string[]) {
    this.angehaengt.push({ pfad, roh: inhalt.toString('utf8'), flags });
    return { uid: 90 + this.angehaengt.length };
  }
  async messageDelete() {
    return true;
  }
  async messageMove() {
    return {};
  }
  async messageFlagsAdd() {
    return true;
  }
  async messageFlagsRemove() {
    return true;
  }
}

const KONTEN = JSON.stringify([{ name: 'privat', host: 'imap.example.test', benutzer: 'robin@example.test' }]);
const env = { PLUGIN_KONTEN: KONTEN, PLUGIN_PASSWOERTER: JSON.stringify({ privat: 'geheim-pw-123' }), PLUGIN_SIGNATUR_TEXT: 'Viele Grüße\nRobin' };

function aufbau(originalRoh = ORIGINAL_ROH) {
  const doppel = new Doppel();
  doppel.quellen.set(5, { roh: Buffer.from(originalRoh), flags: ['\\Seen'], betreff: 'Zugang' });
  const defs = () => lokaleWerkzeuge(mailWerkzeuge({ konten: () => baueKonten(env, () => doppel) }));
  const rufe = async (name: string, a: Record<string, unknown>) => {
    const r = await verarbeite(defs(), { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: a } });
    const res = r!.result as { isError?: boolean; content: { text: string }[] };
    return { isError: res.isError, text: res.content[0]!.text };
  };
  return { doppel, rufe };
}

/** Kopfzeilen ohne Faltung. */
const kopf = (roh: string): string => (roh.split(/\r?\n\r?\n/)[0] ?? '').replace(/\r?\n[ \t]+/g, ' ');
const verlauf = (roh: string) => ({ inReplyTo: /^In-Reply-To: (.*)$/im.exec(kopf(roh))?.[1], references: /^References: (.*)$/im.exec(kopf(roh))?.[1] });

describe('antwort_entwurf mit zitat', () => {
  test('Vorgabe und "voll": Zitat mit Passwort wie bisher (der Fall greift)', async () => {
    for (const z of [{}, { zitat: 'voll' }]) {
      const { doppel, rufe } = aufbau();
      const r = await rufe('antwort_entwurf', { uid: 5, text: 'Danke', ...z });
      expect(r.isError).toBeUndefined();
      const p = await PostalMime.parse(doppel.angehaengt[0]!.roh);
      expect(p.text).toContain(GEHEIM);
      expect(p.html).toContain(GEHEIM);
      expect(p.text).toContain('schrieb');
    }
  });

  test('"ohne": kein Zitat, kein Passwort, Verlauf bleibt', async () => {
    const { doppel, rufe } = aufbau();
    const r = await rufe('antwort_entwurf', { uid: 5, text: 'Danke', zitat: 'ohne' });
    expect(r.isError).toBeUndefined();
    const roh = doppel.angehaengt[0]!.roh;
    const p = await PostalMime.parse(roh);
    for (const s of [roh, p.text ?? '', p.html ?? '', r.text]) {
      expect(s).not.toContain(GEHEIM);
      expect(s).not.toContain(LINK);
    }
    expect(p.text).toContain('Danke');
    expect(p.text).toContain('Robin');
    expect(p.text).not.toContain('schrieb');
    expect(p.html).not.toContain('<blockquote');
    expect(verlauf(roh)).toEqual({ inReplyTo: '<orig@example.test>', references: '<alt@example.test> <orig@example.test>' });
    expect(r.text).toContain('"zitat":"ohne"');
  });

  test('Liste: nur die Zeilen mit dem Teiltext fallen weg, der Rest des Zitats bleibt, Verlauf bleibt', async () => {
    const { doppel, rufe } = aufbau();
    const r = await rufe('antwort_entwurf', { uid: 5, text: 'Danke', zitat: ['passwort:', 'send.example.test'] });
    expect(r.isError).toBeUndefined();
    const roh = doppel.angehaengt[0]!.roh;
    const p = await PostalMime.parse(roh);
    for (const s of [roh, p.text ?? '', p.html ?? '', r.text]) {
      expect(s).not.toContain(GEHEIM);
      expect(s).not.toContain(LINK);
    }
    expect(p.text).toContain('> Hallo Robin,');
    expect(p.text).toContain('> Danke und Grüße');
    expect(p.html).toContain('<blockquote');
    expect(p.html).toContain('Hallo Robin,');
    expect(verlauf(roh)).toEqual({ inReplyTo: '<orig@example.test>', references: '<alt@example.test> <orig@example.test>' });
    expect(JSON.parse(r.text).zitat_treffer).toEqual([1, 1]);
  });

  test('Liste: das Passwort, das nur im HTML-Teil des Originals steht, fällt ebenfalls weg', async () => {
    const { doppel, rufe } = aufbau(ORIGINAL_HTML_ROH);
    const r = await rufe('antwort_entwurf', { uid: 5, text: 'Danke', zitat: ['Passwort'] });
    expect(r.isError).toBeUndefined();
    const roh = doppel.angehaengt[0]!.roh;
    const p = await PostalMime.parse(roh);
    for (const s of [roh, p.text ?? '', p.html ?? '', r.text]) expect(s).not.toContain(GEHEIM);
    expect(p.html).toContain('Hallo Robin,');
  });

  test('Teiltext ohne Treffer: Fehler mit Nummer, nichts abgelegt, der Teiltext steht nicht im Fehler', async () => {
    const { doppel, rufe } = aufbau();
    const r = await rufe('antwort_entwurf', { uid: 5, text: 'Danke', zitat: ['Passwort', 'Quokka-Geheimnis-0815'] });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('Eintrag 2');
    expect(r.text).not.toContain('Quokka');
    expect(r.text).not.toContain(GEHEIM);
    expect(doppel.angehaengt.length).toBe(0);
  });

  test('ungültige Werte werden abgelehnt, ohne den Wert zu nennen', async () => {
    const { doppel, rufe } = aufbau();
    for (const z of ['Quokka-0815', [], [''], [' '], [3], 7]) {
      const r = await rufe('antwort_entwurf', { uid: 5, text: 'Danke', zitat: z });
      expect(r.isError).toBe(true);
      expect(r.text).not.toContain('Quokka');
    }
    expect(doppel.angehaengt.length).toBe(0);
  });
});

describe('entwurf_aendern mit zitat', () => {
  /** Ein Antwortentwurf mit vollem Zitat im Drafts-Ordner, so wie antwort_entwurf ihn anlegt. */
  async function mitEntwurf() {
    const a = aufbau();
    await a.rufe('antwort_entwurf', { uid: 5, text: 'Alter Text' });
    a.doppel.quellen.set(7, { roh: Buffer.from(a.doppel.angehaengt[0]!.roh), flags: ['\\Draft'], betreff: 'Re: Zugang' });
    a.doppel.angehaengt.length = 0;
    return a;
  }

  test('Ausgangslage: der Entwurf trägt das Passwort im Zitat', async () => {
    const { doppel } = await mitEntwurf();
    expect(doppel.quellen.get(7)!.roh.toString()).toContain(GEHEIM);
  });

  test('"ohne" mit neuem Text: Zitat weg, Verlauf unverändert', async () => {
    const { doppel, rufe } = await mitEntwurf();
    const vorher = verlauf(doppel.quellen.get(7)!.roh.toString());
    const r = await rufe('entwurf_aendern', { uid: 7, text: 'Neuer Text', zitat: 'ohne' });
    expect(r.isError).toBeUndefined();
    const roh = doppel.angehaengt[0]!.roh;
    const p = await PostalMime.parse(roh);
    for (const s of [roh, p.text ?? '', p.html ?? '', r.text]) {
      expect(s).not.toContain(GEHEIM);
      expect(s).not.toContain(LINK);
    }
    expect(p.text).toContain('Neuer Text');
    expect(p.text).toContain('Robin');
    expect(p.html).not.toContain('<blockquote');
    expect(verlauf(roh)).toEqual(vorher);
    expect(verlauf(roh).inReplyTo).toBe('<orig@example.test>');
    expect(JSON.parse(r.text).zitat_behalten).toBe(false);
  });

  test('"ohne" ohne text: Text vor dem Zitat bleibt, nur das Zitat fällt weg', async () => {
    const { doppel, rufe } = await mitEntwurf();
    const r = await rufe('entwurf_aendern', { uid: 7, zitat: 'ohne' });
    expect(r.isError).toBeUndefined();
    const p = await PostalMime.parse(doppel.angehaengt[0]!.roh);
    expect(p.text).toContain('Alter Text');
    expect(p.text).not.toContain(GEHEIM);
    expect(p.html).not.toContain(GEHEIM);
  });

  test('Liste ohne text: Zeilen fallen weg, übriges Zitat und Text bleiben, Verlauf unverändert', async () => {
    const { doppel, rufe } = await mitEntwurf();
    const vorher = verlauf(doppel.quellen.get(7)!.roh.toString());
    const r = await rufe('entwurf_aendern', { uid: 7, zitat: ['Passwort', 'send.example.test'] });
    expect(r.isError).toBeUndefined();
    const roh = doppel.angehaengt[0]!.roh;
    const p = await PostalMime.parse(roh);
    for (const s of [roh, p.text ?? '', p.html ?? '', r.text]) {
      expect(s).not.toContain(GEHEIM);
      expect(s).not.toContain(LINK);
    }
    expect(p.text).toContain('Alter Text');
    expect(p.text).toContain('> Hallo Robin,');
    expect(p.text).toContain('> Danke und Grüße');
    expect(p.html).toContain('<blockquote');
    expect(verlauf(roh)).toEqual(vorher);
    expect(JSON.parse(r.text).zitat_treffer).toEqual([1, 1]);
  });

  test('Liste mit neuem Text', async () => {
    const { doppel, rufe } = await mitEntwurf();
    const r = await rufe('entwurf_aendern', { uid: 7, text: 'Neu', zitat: ['Passwort'] });
    expect(r.isError).toBeUndefined();
    const p = await PostalMime.parse(doppel.angehaengt[0]!.roh);
    expect(p.text).toContain('Neu');
    expect(p.text).not.toContain(GEHEIM);
    expect(p.text).toContain('> Danke und Grüße');
  });

  test('Teiltext ohne Treffer: Fehler, alter Entwurf bleibt, nichts abgelegt, nichts im Fehler', async () => {
    const { doppel, rufe } = await mitEntwurf();
    const r = await rufe('entwurf_aendern', { uid: 7, zitat: ['Quokka-Geheimnis-0815'] });
    expect(r.isError).toBe(true);
    expect(r.text).not.toContain('Quokka');
    expect(doppel.angehaengt.length).toBe(0);
  });

  test('ohne zitat und "voll": Entwurf behält das Zitat wie bisher', async () => {
    for (const z of [{}, { zitat: 'voll' }]) {
      const { doppel, rufe } = await mitEntwurf();
      const r = await rufe('entwurf_aendern', { uid: 7, text: 'Neu', ...z });
      expect(r.isError).toBeUndefined();
      const p = await PostalMime.parse(doppel.angehaengt[0]!.roh);
      expect(p.text).toContain(GEHEIM);
    }
  });
});

describe('Bausteine', () => {
  const o: Original = { von: { address: 'k@example.test' }, an: [], cc: [], antwortAn: [], betreff: 'x', messageId: '<m@example.test>', references: ['<r@example.test>'], datum: null, text: `Hallo\r\nPasswort: ${GEHEIM}\r\nEnde`, html: null };

  test('kuerzeOriginal lässt Verlaufsfelder unberührt und trennt CRLF', () => {
    const k = kuerzeOriginal(o, ['passwort']);
    expect(k.original.text).toBe('Hallo\nEnde');
    expect(k.original.messageId).toBe(o.messageId);
    expect(k.original.references).toEqual(o.references);
    expect(k.treffer).toEqual([1]);
  });

  test('Teiltexte: Groß und Klein und Leerraum egal', () => {
    expect(kuerzeOriginal({ ...o, text: 'a\nPASSWORT:   x\nb' }, ['passwort: x']).original.text).toBe('a\nb');
  });

  test('zitatAnwenden "voll" gibt den Entwurf unverändert zurück', () => {
    const alt = { text: 'a\n\nAm 20.11.2026 um 10:00 schrieb X:\n\n> Passwort 1\n', html: null };
    expect(zitatAnwenden(alt, { art: 'voll' }).alt).toBe(alt);
  });

  test('Entwurf nur als Text: Liste kürzt, das HTML kommt aus dem gekürzten Text', () => {
    const alt = { text: 'Neu\n\nAm 20.11.2026 um 10:00 schrieb X:\n\n> Hallo\n> Passwort 1\n', html: null };
    const r = ersetzeText(zitatAnwenden(alt, { art: 'kuerzen', teile: ['Passwort'] }).alt, 'Neu', null);
    expect(r.text).not.toContain('Passwort');
    expect(r.html).not.toContain('Passwort');
    expect(r.html).toContain('Hallo');
  });
});
