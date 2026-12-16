import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ImapLike, ImapNachricht, ImapSuche } from '../imap.ts';
import { baueAntwort, baueNeu, signaturTeil } from '../bau.ts';
import { baueKonten, leseKonten, lesePasswoerter, leseSignatur } from '../konten.ts';
import { lokaleWerkzeuge, starteWaechter, verarbeite } from '../server.ts';
import type { ImapClient } from '../waechter.ts';
import { mailWerkzeuge } from '../werkzeuge.ts';

const wurzel = mkdtempSync(join(tmpdir(), 'mail-plugin-'));
afterAll(() => rmSync(wurzel, { recursive: true, force: true }));

const warte = async (bis: () => boolean, ms = 2000): Promise<void> => {
  const t = Date.now();
  while (!bis() && Date.now() - t < ms) await Bun.sleep(5);
  if (!bis()) throw new Error('Zeitüberschreitung im Test');
};

/** IMAP-Test-Doppel für den Wächter: UIDNEXT und UIDVALIDITY je Ordner einstellbar, `exists` auslösbar. */
class WaechterDoppel implements ImapClient {
  usable = true;
  uidNext: Record<string, number> = { INBOX: 5, Gesendet: 3 };
  uidValidity = 1;
  ordner = [{ path: 'INBOX' }, { path: 'Gesendet', specialUse: '\\Sent' }];
  private handler: Record<string, (() => void)[]> = {};
  async connect() {}
  async list() {
    return this.ordner;
  }
  async mailboxOpen() {}
  async status(pfad: string) {
    return { uidNext: this.uidNext[pfad], uidValidity: this.uidValidity };
  }
  on(e: 'exists' | 'close' | 'error', f: (...a: unknown[]) => void) {
    (this.handler[e] ??= []).push(f);
  }
  ausloesen(e: string) {
    for (const f of this.handler[e] ?? []) f();
  }
  async logout() {
    this.usable = false;
  }
}

const KONTEN = JSON.stringify([{ name: 'privat', host: 'imap.example.test', benutzer: 'robin@example.test' }]);
const PASS = JSON.stringify({ privat: 'geheim-pw-123' });

let daten: string;
let nr = 0;
beforeEach(() => {
  daten = join(wurzel, `daten-${++nr}`);
});

const starte = (env: Record<string, string | undefined>, d: WaechterDoppel, statusMs?: number) => {
  const meldungen: { art: string; text: string; daten: unknown }[] = [];
  const logs: string[] = [];
  const w = starteWaechter({ env, daten, melde: (art, text, d) => meldungen.push({ art, text, daten: d }), log: (z) => logs.push(z), client: () => d, sentMs: 3600_000, backoffMinMs: 5, statusMs });
  return { w, meldungen, logs };
};

describe('Wächter und Ereignis mail.neu', () => {
  test('neue Mail im Posteingang wird als mail.neu gemeldet, nur mit Kontoname und Zahl', async () => {
    const d = new WaechterDoppel();
    const { w, meldungen, logs } = starte({ PLUGIN_KONTEN: KONTEN, PLUGIN_PASSWOERTER: PASS }, d);
    await warte(() => logs.some((z) => z.includes('verbunden')));
    expect(meldungen).toEqual([]);
    d.uidNext.INBOX = 7;
    d.ausloesen('exists');
    await warte(() => meldungen.length === 1);
    expect(meldungen[0]).toEqual({ art: 'mail.neu', text: 'privat: 2 neu', daten: { konto: 'privat', neu: 2, gesendet: 0 } });
    expect(JSON.stringify([meldungen, logs])).not.toContain('geheim-pw-123');
    await Promise.all(w.map((x) => x.stop()));
  });

  test('nachholen false: kein Wächter, kein mail.neu für das Konto, das andere läuft (A-3000)', async () => {
    const konten = JSON.stringify([
      { name: 'privat', host: 'imap.example.test', benutzer: 'robin@example.test', nachholen: false },
      { name: 'firma', host: 'imap.example.test', benutzer: 'a@example.test' },
    ]);
    const d = new WaechterDoppel();
    const { w, meldungen, logs } = starte({ PLUGIN_KONTEN: konten, PLUGIN_PASSWOERTER: JSON.stringify({ privat: 'p1', firma: 'p2' }) }, d);
    expect(w.length).toBe(1);
    expect(logs).toContain('Wächter privat aus: nachholen false');
    await warte(() => logs.some((z) => z.includes('Wächter firma: verbunden')));
    d.uidNext.INBOX = 6;
    d.ausloesen('exists');
    await warte(() => meldungen.length === 1);
    expect(meldungen.map((m) => (m.daten as { konto: string }).konto)).toEqual(['firma']);
    await Promise.all(w.map((x) => x.stop()));
  });

  test('Feld nachholen: fehlt = true, false bleibt false, kein Boolean ist ein Fehler', () => {
    const k = (extra: string) => leseKonten({ PLUGIN_KONTEN: `[{"name":"a","host":"h","benutzer":"u"${extra}}]` });
    const wert = (r: ReturnType<typeof leseKonten>) => (r.ok ? r.wert[0]!.nachholen : 'fehler');
    expect(wert(k(''))).toBe(true);
    expect(wert(k(',"nachholen":true'))).toBe(true);
    expect(wert(k(',"nachholen":false'))).toBe(false);
    expect(wert(k(',"nachholen":"nein"'))).toBe('fehler');
  });

  test('Lücke nach einem Neustart zählt genau einmal (Stand aus daten/)', async () => {
    mkdirSync(daten, { recursive: true });
    writeFileSync(join(daten, 'stand-privat.json'), JSON.stringify({ INBOX: { uidNext: 2, uidValidity: '1' }, Gesendet: { uidNext: 3, uidValidity: '1' } }));
    const d = new WaechterDoppel();
    const { w, meldungen } = starte({ PLUGIN_KONTEN: KONTEN, PLUGIN_PASSWOERTER: PASS }, d);
    await warte(() => meldungen.length === 1);
    expect(meldungen[0]!.text).toBe('privat: 3 neu');
    await Bun.sleep(30);
    expect(meldungen.length).toBe(1);
    await Promise.all(w.map((x) => x.stop()));
  });

  test('geänderte UIDVALIDITY setzt eine Basis ohne Zählung', async () => {
    mkdirSync(daten, { recursive: true });
    writeFileSync(join(daten, 'stand-privat.json'), JSON.stringify({ INBOX: { uidNext: 1, uidValidity: '99' } }));
    const d = new WaechterDoppel();
    const { w, meldungen, logs } = starte({ PLUGIN_KONTEN: KONTEN, PLUGIN_PASSWOERTER: PASS }, d);
    await warte(() => logs.some((z) => z.includes('UIDVALIDITY')));
    await Bun.sleep(30);
    expect(meldungen).toEqual([]);
    await Promise.all(w.map((x) => x.stop()));
  });

  test('Ausfalltest: ohne Passwörter eine Logzeile, kein Wächter, kein Absturz', () => {
    const { w, logs } = starte({ PLUGIN_KONTEN: KONTEN }, new WaechterDoppel());
    expect(w).toEqual([]);
    expect(logs).toEqual(['Wächter aus: Einstellung passwoerter fehlt']);
  });

  test('Ausfalltest: Konto ohne Passwort wird übersprungen, die anderen laufen', async () => {
    const konten = JSON.stringify([
      { name: 'privat', host: 'h', benutzer: 'a' },
      { name: 'firma', host: 'h', benutzer: 'b' },
    ]);
    const { w, logs } = starte({ PLUGIN_KONTEN: konten, PLUGIN_PASSWOERTER: PASS }, new WaechterDoppel());
    expect(w.length).toBe(1);
    expect(logs.some((z) => z.includes('firma aus: kein Passwort'))).toBe(true);
    await Promise.all(w.map((x) => x.stop()));
  });

  test('Ausfalltest: Server nicht erreichbar, der Wächter versucht es mit Backoff und stürzt nicht', async () => {
    const d = new WaechterDoppel();
    d.connect = async () => {
      throw new Error('ECONNREFUSED');
    };
    const { w, logs } = starte({ PLUGIN_KONTEN: KONTEN, PLUGIN_PASSWOERTER: PASS }, d);
    await warte(() => logs.filter((z) => z.includes('warte')).length >= 2);
    await Promise.all(w.map((x) => x.stop()));
  });

  test('EXISTS während eines laufenden Abgleichs führt zu einem zweiten Abgleich und zur Meldung (A-3056)', async () => {
    const d = new WaechterDoppel();
    let freigeben: () => void = () => {};
    let sperre: Promise<void> | null = null;
    const original = d.status.bind(d);
    d.status = async (pfad: string) => {
      const stand = await original(pfad);
      // Der erste STATUS nach dem Verbinden hält an und liefert den Stand von vorher.
      const s = sperre;
      sperre = null;
      if (s) await s;
      return stand;
    };
    const { w, meldungen, logs } = starte({ PLUGIN_KONTEN: KONTEN, PLUGIN_PASSWOERTER: PASS }, d);
    await warte(() => logs.some((z) => z.includes('verbunden')));
    sperre = new Promise<void>((r) => (freigeben = r));
    d.ausloesen('exists');
    await Bun.sleep(10);
    d.uidNext.INBOX = 6;
    d.ausloesen('exists');
    await Bun.sleep(10);
    expect(meldungen).toEqual([]);
    freigeben();
    await warte(() => meldungen.length === 1);
    expect(meldungen[0]).toEqual({ art: 'mail.neu', text: 'privat: 1 neu', daten: { konto: 'privat', neu: 1, gesendet: 0 } });
    // Eine Logzeile je Zählung: Konto, Ordner, UIDNEXT alt und neu
    expect(logs).toContain('Wächter privat: zaehlung, INBOX: UIDNEXT von 5 auf 6, offen 1');
    await Promise.all(w.map((x) => x.stop()));
  });

  test('hängender STATUS: nach der Frist Logzeile, Verbindung zu, Neuverbindung zählt nach (A-3056)', async () => {
    const d = new WaechterDoppel();
    d.connect = async () => {
      d.usable = true;
    };
    let haenge = false;
    const original = d.status.bind(d);
    d.status = (pfad: string) => {
      if (haenge) {
        haenge = false;
        return new Promise(() => {});
      }
      return original(pfad);
    };
    const { w, meldungen, logs } = starte({ PLUGIN_KONTEN: KONTEN, PLUGIN_PASSWOERTER: PASS }, d, 30);
    await warte(() => logs.filter((z) => z.includes('verbunden')).length === 1);
    haenge = true;
    d.uidNext.INBOX = 6;
    d.ausloesen('exists');
    await warte(() => logs.some((z) => z.includes('STATUS INBOX ohne Antwort nach')));
    await warte(() => logs.filter((z) => z.includes(', verbunden in')).length === 2);
    await warte(() => meldungen.length === 1);
    expect(meldungen[0]!.text).toBe('privat: 1 neu');
    expect(logs.some((z) => z.includes('warte, STATUS ohne Antwort, neuer Versuch'))).toBe(true);
    await Promise.all(w.map((x) => x.stop()));
  });
});

describe('Einstellungen', () => {
  test('ein Parsefehler in passwoerter gibt das Passwort nicht aus', () => {
    const r = lesePasswoerter({ PLUGIN_PASSWOERTER: '{"privat":"geheim-pw-123' });
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).not.toContain('geheim');
  });

  test('ein Parsefehler in konten nennt den Rohtext nicht', () => {
    const r = leseKonten({ PLUGIN_KONTEN: '[{"name":"x" geheim' });
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).not.toContain('geheim');
  });

  test('konten prüft Pflichtfelder, Port und doppelte Namen', () => {
    expect(leseKonten({ PLUGIN_KONTEN: '[{"name":"a"}]' }).ok).toBe(false);
    expect(leseKonten({ PLUGIN_KONTEN: '[{"name":"a","host":"h","benutzer":"u","port":0}]' }).ok).toBe(false);
    expect(leseKonten({ PLUGIN_KONTEN: '[{"name":"a","host":"h","benutzer":"u"},{"name":"a","host":"h","benutzer":"u"}]' }).ok).toBe(false);
    const r = leseKonten({ PLUGIN_KONTEN: '[{"name":"a","host":"h","benutzer":"u","loeschen":"papierkorb"}]' });
    expect(r.ok && r.wert[0]).toMatchObject({ port: 993, adresse: 'u', anzeigename: null, loeschen: 'papierkorb' });
  });

  test('From-Name: Konto mit Namen, sonst absender_name, sonst leer, nie der Kontoname (A-2395)', async () => {
    const konten = (anzeigename?: string) => JSON.stringify([{ name: 'mailcow', host: 'imap.example.test', benutzer: 'erika@example.test', ...(anzeigename ? { anzeigename } : {}) }]);
    const pass = JSON.stringify({ mailcow: 'geheim-pw-123' });
    const original = { von: { name: 'Max', address: 'max@example.test' }, antwortAn: [], an: [], cc: [], betreff: 'Frage', messageId: '<a@example.test>', references: [], datum: new Date('2026-11-20T10:00:00Z'), text: 'Hallo', html: null };
    // Der Kopf From: steht im Rohtext, nodemailer kodiert Anführungszeichen nur bei Bedarf.
    const von = (roh: Buffer) => /^From: (.*)$/m.exec(roh.toString())![1]!;
    const faelle: [string, Record<string, string>, string][] = [
      ['Konto mit Namen behält ihn, auch mit absender_name', { PLUGIN_KONTEN: konten('Erika Muster'), PLUGIN_ABSENDER_NAME: 'Max Beispiel' }, 'Erika Muster'],
      ['ohne Kontoname nimmt absender_name', { PLUGIN_KONTEN: konten(), PLUGIN_ABSENDER_NAME: ' Max Beispiel ' }, 'Max Beispiel'],
      ['ohne beides nur die Adresse', { PLUGIN_KONTEN: konten() }, ''],
      ['leeres absender_name zählt als fehlend', { PLUGIN_KONTEN: konten(), PLUGIN_ABSENDER_NAME: '  ' }, ''],
    ];
    for (const [titel, e, erwartet] of faelle) {
      const a = baueKonten({ ...e, PLUGIN_PASSWOERTER: pass })[0]!.absender;
      expect(a.name, titel).toBe(erwartet);
      const neu = von(await baueNeu({ absender: a, an: [{ address: 'x@example.test' }], cc: [], betreff: 'b', text: 'Hallo', signatur: false, anhaenge: [], session: 's' }));
      const antwort = von(await baueAntwort({ original, absender: a, text: 'Danke', allen: false, signatur: false, anhaenge: [], session: 's' }));
      for (const kopf of [neu, antwort]) {
        expect(kopf, titel).not.toContain('mailcow');
        expect(kopf, titel).toContain('erika@example.test');
        if (erwartet) expect(kopf, titel).toContain(erwartet);
        else expect(kopf, titel).toBe('erika@example.test');
      }
    }
  });

  test('Signatur: nur Text, nur HTML, beides leer', async () => {
    const basis = { PLUGIN_KONTEN: KONTEN, PLUGIN_PASSWOERTER: PASS };
    const entwurf = async (env: Record<string, string | undefined>) => {
      const a = baueKonten({ ...basis, ...env })[0]!.absender;
      const roh = (await baueNeu({ absender: a, an: [{ address: 'x@example.test' }], cc: [], betreff: 'b', text: 'Hallo', signatur: true, anhaenge: [], session: 's' })).toString();
      return { a, roh };
    };
    expect(leseSignatur({})).toBeNull();
    expect(leseSignatur({ PLUGIN_SIGNATUR_TEXT: ' Gruß\nMax ' })).toEqual({ html: '', text: 'Gruß\nMax' });

    const nurText = await entwurf({ PLUGIN_SIGNATUR_TEXT: 'Viele Grüße\nMax' });
    expect(nurText.a.signatur).toBe('Viele Grüße\nMax');
    expect(nurText.a.signaturHtml).toBeUndefined();
    expect(signaturTeil(nurText.a, true)?.html).toContain('Viele Grüße<br>Max');
    expect(nurText.roh).toContain('Viele Gr');
    expect(nurText.roh).toContain('<br>Max');

    const nurHtml = baueKonten({ ...basis, PLUGIN_SIGNATUR_HTML: '<p>HTML-Gruß</p>' })[0]!.absender;
    expect(nurHtml.signatur).toBe('');
    expect(signaturTeil(nurHtml, true)?.text).toBe('HTML-Gruß');
    const beide = baueKonten({ ...basis, PLUGIN_SIGNATUR_HTML: '<p>HTML-Gruß</p>', PLUGIN_SIGNATUR_TEXT: 'Text-Gruß' })[0]!.absender;
    expect(signaturTeil(beide, true)?.text).toBe('Text-Gruß');

    const leer = baueKonten({ ...basis, PLUGIN_SIGNATUR_HTML: ' ', PLUGIN_SIGNATUR_TEXT: '' })[0]!.absender;
    expect(leer.signatur).toBe('');
    expect(leer.signaturHtml).toBeUndefined();
    expect(signaturTeil(leer, true)).toBeNull();
  });

  test('ein Konto ohne Passwort ist nicht bereit und nennt keinen Wert', () => {
    const k = baueKonten({ PLUGIN_KONTEN: KONTEN, PLUGIN_PASSWOERTER: '{}' });
    expect(k[0]!.nichtBereit?.()).toBe('Kein Passwort für Konto privat in der Einstellung passwoerter');
  });
});

/** IMAP-Test-Doppel für die Werkzeuge. */
class WerkzeugDoppel implements ImapLike {
  usable = true;
  angehaengt: { pfad: string; roh: string; flags: string[] }[] = [];
  async connect() {}
  async logout() {
    this.usable = false;
  }
  async list() {
    return [{ path: 'INBOX' }, { path: 'Drafts', specialUse: '\\Drafts' }, { path: 'Trash', specialUse: '\\Trash' }, { path: 'Archive', specialUse: '\\Archive' }, { path: '[Gmail]/Alle Nachrichten', specialUse: '\\All' }, { path: 'Projekte' }];
  }
  async status() {
    return { uidNext: 3, uidValidity: 1 };
  }
  async getMailboxLock() {
    return { release() {} };
  }
  async search(_q: ImapSuche) {
    return [1, 2];
  }
  async *fetch(range?: number[] | string): AsyncIterable<ImapNachricht> {
    // Wie der Server: nur UIDs, die es gibt (1 und 2), wenn eine Liste angefragt wird.
    const gibt = (u: number): boolean => !Array.isArray(range) || range.includes(u);
    if (gibt(1)) yield { uid: 1, envelope: { subject: 'Eins', from: [{ name: 'A', address: 'a@example.test' }] }, flags: new Set(['\\Seen']) };
    if (gibt(2)) yield { uid: 2, envelope: { subject: 'Zwei', messageId: '<zwei@example.test>', inReplyTo: '<eins@example.test>', from: [{ address: 'b@example.test' }], to: [{ name: 'C', address: 'c@example.test' }], date: new Date('2026-11-20T10:00:00Z') }, flags: new Set<string>(['\\Draft']), headers: Buffer.from('References: <alt@example.test>\r\n <eins@example.test>\r\n') };
  }
  async fetchOne(uid: string): Promise<ImapNachricht | false> {
    if (uid !== '2') return false;
    const source = Buffer.from('From: b@example.test\r\nTo: c@example.test\r\nSubject: Zwei\r\nMessage-ID: <zwei@example.test>\r\nContent-Type: text/plain\r\n\r\nText\r\n');
    return { uid: 2, envelope: { subject: 'Zwei', messageId: '<zwei@example.test>', from: [{ address: 'b@example.test' }], to: [{ address: 'c@example.test' }] }, flags: new Set<string>(['\\Draft']), source };
  }
  async append(pfad: string, inhalt: Buffer, flags: string[]) {
    this.angehaengt.push({ pfad, roh: inhalt.toString('utf8'), flags });
    return { uid: 9 };
  }
  async messageDelete() {
    return true;
  }
  /** Reihenfolge der Schreibaufrufe, damit der Test sieht: erst \Seen, dann MOVE. */
  schreibaufrufe: string[] = [];
  async messageMove(_u: string, ziel: string) {
    this.schreibaufrufe.push(`move:${ziel}`);
    return {};
  }
  async messageFlagsAdd(_u: string, flags: string[]) {
    this.schreibaufrufe.push(`flags:${flags.join(',')}`);
    return true;
  }
  async messageFlagsRemove(u: string, flags: string[]) {
    this.schreibaufrufe.push(`ohne:${u}:${flags.join(',')}`);
    return true;
  }
}

describe('Protokoll und Werkzeuge', () => {
  const doppel = new WerkzeugDoppel();
  const env = { PLUGIN_KONTEN: KONTEN, PLUGIN_PASSWOERTER: PASS };
  const defs = () => lokaleWerkzeuge(mailWerkzeuge({ konten: () => baueKonten(env, () => doppel), triageDatei: () => join(wurzel, 'triage.json') }));
  const rufe = async (name: string, a: Record<string, unknown>) => {
    const r = await verarbeite(defs(), { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: a } });
    const res = r!.result as { isError?: boolean; content: { text: string }[]; structuredContent?: Record<string, unknown> };
    return { isError: res.isError, text: res.content[0]!.text, struktur: res.structuredContent };
  };

  test('tools/list: Namen ohne Präfix, readOnlyHint nur bei den neun Lesewerkzeugen', async () => {
    const r = await verarbeite(defs(), { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const tools = (r!.result as { tools: { name: string; annotations: { readOnlyHint: boolean } }[] }).tools;
    expect(tools.map((t) => t.name).sort()).toEqual(['als_pdf', 'anhang_speichern', 'antwort_entwurf', 'entwurf_aendern', 'entwurf_finde', 'entwurf_loeschen', 'entwurf_neu', 'entwuerfe_liste', 'gesendet_finde', 'konto_pruefe', 'lesen', 'nachhol_zaehle', 'neue_seit', 'posteingang', 'markieren', 'suchen', 'triage_merke', 'verschieben'].sort());
    expect(tools.filter((t) => t.annotations.readOnlyHint).map((t) => t.name).sort()).toEqual(['entwuerfe_liste', 'entwurf_finde', 'gesendet_finde', 'konto_pruefe', 'lesen', 'nachhol_zaehle', 'neue_seit', 'posteingang', 'suchen']);
  });

  test('die plugin.yml und tools/list nennen dieselben Werkzeuge', async () => {
    const yml = readFileSync(join(import.meta.dir, '..', 'plugin.yml'), 'utf8');
    // Nur der Block werkzeuge: (bis rechte:), sonst zählt rechte.lesen als Werkzeug lesen.
    const block = yml.slice(yml.indexOf('\nwerkzeuge:'), yml.indexOf('\nrechte:'));
    // takt kommt aus takt.ts (braucht den laufenden Prozess), nicht aus mailWerkzeuge: sein Gegenstück prüft test/takt.test.ts.
    const imYml = [...block.matchAll(/^ {2}([a-z_]+):/gm)].map((m) => m[1]!).filter((n) => n !== 'takt');
    expect(imYml.sort()).toEqual(defs().map((d) => d.name).sort());
  });

  test('posteingang liefert die Mails aus dem Doppel', async () => {
    const r = await rufe('posteingang', {});
    expect(r.isError).toBeUndefined();
    expect(r.text).toContain('Zwei');
    expect(r.text).toContain('b@example.test');
  });

  test('posteingang, suchen und entwuerfe_liste liefern zusätzlich structuredContent, der Text bleibt', async () => {
    for (const [name, a] of [['posteingang', {}], ['suchen', { von: 'b' }], ['entwuerfe_liste', {}]] as const) {
      const r = await rufe(name, a);
      expect(r.isError).toBeUndefined();
      expect(JSON.parse(r.text).konto).toBe('privat');
      const mails = r.struktur!.mails as Record<string, unknown>[];
      expect(mails.map((m) => m.uid)).toEqual([2, 1]);
      expect(r.struktur!.konto).toBe('privat');
      expect(mails[0]).toEqual({
        konto: 'privat',
        ordner: name === 'entwuerfe_liste' ? 'Drafts' : 'INBOX',
        uid: 2,
        message_id: '<zwei@example.test>',
        betreff: 'Zwei',
        von: [{ name: null, adresse: 'b@example.test' }],
        an: [{ name: 'C', adresse: 'c@example.test' }],
        cc: [],
        datum: '2026-11-20T10:00:00.000Z',
        flags: ['\\Draft'],
        in_reply_to: '<eins@example.test>',
        references: ['<alt@example.test>', '<eins@example.test>'],
      });
      expect(mails[1]).toMatchObject({ uid: 1, message_id: null, in_reply_to: null, references: [], flags: ['\\Seen'] });
    }
    expect((await rufe('posteingang', {})).text).toContain('"ungelesen":true');
  });

  test('Werkzeuge ohne Liste liefern kein structuredContent', async () => {
    expect((await rufe('triage_merke', { message_id: '<x@y>', gate: 'klar', aktion: 'archiviert' })).struktur).toBeUndefined();
  });

  test('plugin.yml führt die Rollenregel, und die Datei liegt im Plugin', () => {
    const yml = readFileSync(join(import.meta.dir, '..', 'plugin.yml'), 'utf8');
    expect(yml).toMatch(/^rules: \[rules\/mail\.md\]$/m);
    expect(readFileSync(join(import.meta.dir, '..', 'rules', 'mail.md'), 'utf8').length).toBeGreaterThan(500);
  });

  test('unbekanntes Argument und unbekanntes Werkzeug werden abgelehnt', async () => {
    const r = await rufe('posteingang', { sql: 'x' });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('unbekanntes Argument');
    const u = await verarbeite(defs(), { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'senden', arguments: {} } });
    expect(u!.error).toBeDefined();
  });

  test('A-2402: an, cc und anhaenge nehmen im Schema einen Text oder eine Liste, der Client lehnt den String nicht vorher ab', async () => {
    const r = await verarbeite(defs(), { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const tools = (r!.result as { tools: { name: string; inputSchema: { properties: Record<string, { type?: string; oneOf?: { type: string }[] }> } }[] }).tools;
    const felder = [['entwurf_neu', 'an'], ['entwurf_neu', 'cc'], ['entwurf_neu', 'anhaenge'], ['antwort_entwurf', 'anhaenge'], ['entwurf_aendern', 'an'], ['entwurf_aendern', 'cc'], ['entwurf_aendern', 'anhaenge']] as const;
    for (const [w, f] of felder) {
      const s = tools.find((t) => t.name === w)!.inputSchema.properties[f]!;
      expect(s.type, `${w}.${f}`).toBeUndefined();
      expect(s.oneOf?.map((x) => x.type).sort(), `${w}.${f}`).toEqual(['array', 'string']);
    }
  });

  test('A-2402: an als Text und als Liste ergeben denselben Entwurf', async () => {
    const mit = async (an: unknown) => {
      const vorher = doppel.angehaengt.length;
      const res = await rufe('entwurf_neu', { an, cc: 'c@example.test', betreff: 'Hallo', text: 'Servus' });
      expect(res.isError).toBeUndefined();
      expect(doppel.angehaengt.length).toBe(vorher + 1);
      const roh = doppel.angehaengt.at(-1)!.roh;
      return { to: /^To:\s*(.+)$/im.exec(roh)?.[1], cc: /^Cc:\s*(.+)$/im.exec(roh)?.[1] };
    };
    const text = await mit('x@example.test');
    const liste = await mit(['x@example.test']);
    expect(text.to).toContain('x@example.test');
    expect(text).toEqual(liste);
  });

  test('entwurf_neu legt einen Entwurf im Drafts-Ordner an und versendet nichts', async () => {
    const r = await rufe('entwurf_neu', { an: ['x@example.test'], betreff: 'Hallo', text: 'Servus' });
    expect(r.isError).toBeUndefined();
    const a = doppel.angehaengt.at(-1)!;
    expect(a.pfad).toBe('Drafts');
    expect(a.flags).toContain('\\Draft');
    expect(a.roh).toContain('Subject: Hallo');
    expect(a.roh).toContain('X-Leitstand-Entwurf');
  });

  describe('Header-Injection in Entwürfen', () => {
    const umbrueche = ['\r\n', '\n', '\r', ' '];
    const gut = { an: ['x@example.test'], betreff: 'Hallo', text: 'Servus' };

    for (const u of umbrueche) {
      const bez = JSON.stringify(u);
      test(`entwurf_neu lehnt Umbruch ${bez} in Betreff, Namen und Adressen ab und legt nichts an`, async () => {
        const vorher = doppel.angehaengt.length;
        const faelle: Record<string, unknown>[] = [
          { ...gut, betreff: `Hallo${u}Bcc: evil@example.test` },
          { ...gut, an: [`"Max${u}Bcc: evil@example.test" <x@example.test>`] },
          { ...gut, cc: [`"Max${u}Bcc: evil@example.test" <x@example.test>`] },
          { ...gut, an: [`x@example.test${u}Bcc: evil@example.test`] },
          { ...gut, an: [`<x@example.test${u}Bcc: evil@example.test>`] },
          { ...gut, cc: [`y@example.test${u}Bcc: evil@example.test`] },
        ];
        for (const f of faelle) {
          const r = await rufe('entwurf_neu', f);
          expect(r.isError).toBe(true);
        }
        expect(doppel.angehaengt.length).toBe(vorher);
      });
    }

    test('entwurf_aendern lehnt Umbruch in Betreff, An und Cc ab und legt nichts an', async () => {
      const vorher = doppel.angehaengt.length;
      for (const f of [{ betreff: 'A\r\nBcc: evil@example.test' }, { an: ['a@example.test\r\nBcc: evil@example.test'] }, { cc: ['"N\nBcc: evil@example.test" <c@example.test>'] }]) {
        const r = await rufe('entwurf_aendern', { uid: 2, ...f });
        expect(r.isError).toBe(true);
        expect(r.text).toMatch(/Zeilenumbruch|ungültige Adresse/);
      }
      expect(doppel.angehaengt.length).toBe(vorher);
    });

    test('ein sauberer Entwurf enthält keine eingeschleuste Kopfzeile', async () => {
      const r = await rufe('entwurf_neu', { ...gut, betreff: 'Bcc: evil@example.test' });
      expect(r.isError).toBeUndefined();
      const roh = doppel.angehaengt.at(-1)!.roh;
      expect(roh).not.toMatch(/^Bcc:/im);
    });
  });

  test('ein Konto ohne Passwort scheitert mit klarer Meldung ohne Wert', async () => {
    const d = lokaleWerkzeuge(mailWerkzeuge({ konten: () => baueKonten({ PLUGIN_KONTEN: KONTEN, PLUGIN_PASSWOERTER: '{}' }, () => doppel) }));
    const r = await verarbeite(d, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'posteingang', arguments: {} } });
    const res = r!.result as { isError?: boolean; content: { text: string }[] };
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain('Kein Passwort');
  });

  test('triage_merke schreibt in die Merkliste', async () => {
    const r = await rufe('triage_merke', { message_id: '<ABC@x>', gate: 'klar', aktion: 'archiviert' });
    expect(r.isError).toBeUndefined();
    expect(readFileSync(join(wurzel, 'triage.json'), 'utf8')).toContain('abc@x');
  });

  describe('markieren', () => {
    const markiere = async (a: Record<string, unknown>) => {
      doppel.schreibaufrufe = [];
      const r = await rufe('markieren', a);
      return { r, aufrufe: doppel.schreibaufrufe };
    };

    test('gelesen true setzt \\Seen, verschiebt nichts', async () => {
      const { r, aufrufe } = await markiere({ uids: [1, 2], gelesen: true });
      expect(r.isError).toBeUndefined();
      expect(aufrufe).toEqual(['flags:\\Seen']);
      expect(r.text).toContain('"markiert":2');
      expect(r.text).toContain('"fehlend":[]');
    });

    test('gelesen false entfernt \\Seen', async () => {
      const { r, aufrufe } = await markiere({ uids: [1], gelesen: false });
      expect(r.isError).toBeUndefined();
      expect(aufrufe).toEqual(['ohne:1:\\Seen']);
      expect(r.text).toContain('"gelesen":false');
    });

    test('unbekannte UID steht in fehlend und wird nicht markiert', async () => {
      const { r, aufrufe } = await markiere({ uids: [1, 99], gelesen: true });
      expect(aufrufe).toEqual(['flags:\\Seen']);
      expect(r.text).toContain('"markiert":1');
      expect(r.text).toContain('"fehlend":[99]');
    });

    test('nur unbekannte UIDs: Fehler, nichts gesetzt', async () => {
      const { r, aufrufe } = await markiere({ uids: [99], gelesen: true });
      expect(r.isError).toBe(true);
      expect(aufrufe).toEqual([]);
    });

    test('leere Liste und fehlendes oder falsches gelesen werden abgelehnt', async () => {
      expect((await markiere({ uids: [], gelesen: true })).r.isError).toBe(true);
      expect((await markiere({ uids: [1] })).r.isError).toBe(true);
      expect((await markiere({ uids: [1], gelesen: 'ja' })).r.isError).toBe(true);
    });
  });

  describe('verschieben und gelesen', () => {
    const lauf = async (ziel: string, extra: Record<string, unknown> = {}) => {
      doppel.schreibaufrufe = [];
      const r = await rufe('verschieben', { uids: [1], ziel, ...extra });
      expect(r.isError).toBeUndefined();
      return { aufrufe: doppel.schreibaufrufe, text: r.text };
    };

    test('Archivziel (\\Archive): erst \\Seen, dann MOVE', async () => {
      const r = await lauf('Archive');
      expect(r.aufrufe).toEqual(['flags:\\Seen', 'move:Archive']);
      expect(r.text).toContain('"gelesen":true');
    });

    test('Gmail "Alle Nachrichten" (\\All) zählt als Archiv', async () => {
      expect((await lauf('[Gmail]/Alle Nachrichten')).aufrufe).toEqual(['flags:\\Seen', 'move:[Gmail]/Alle Nachrichten']);
    });

    test('anderer Ordner: kein Flag, Lesestatus bleibt', async () => {
      const r = await lauf('Projekte');
      expect(r.aufrufe).toEqual(['move:Projekte']);
      expect(r.text).toContain('"gelesen":false');
    });

    test('gelesen:false im Archiv lässt den Status unverändert, gelesen:true markiert auch sonst', async () => {
      expect((await lauf('Archive', { gelesen: false })).aufrufe).toEqual(['move:Archive']);
      expect((await lauf('Projekte', { gelesen: true })).aufrufe).toEqual(['flags:\\Seen', 'move:Projekte']);
    });

    test('gelesen muss true oder false sein', async () => {
      const r = await rufe('verschieben', { uids: [1], ziel: 'Archive', gelesen: 'ja' });
      expect(r.isError).toBe(true);
    });
  });
});

describe('Bundle dist/server.js', () => {
  const bundle = join(import.meta.dir, '..', 'dist', 'server.js');

  test('enthält keinen SMTP-Code', () => {
    const q = readFileSync(bundle, 'utf8');
    expect(q).not.toContain('createTransport');
    expect(q).not.toContain('smtp-connection');
  });

  test('startet über stdio, antwortet auf tools/list und endet mit stdin sauber (Exit 0, ohne Passwörter)', async () => {
    // Seit 1.5.1 verlangt der Start PLUGIN_DATEN (A-2404), ein Datenordner außerhalb des Repos.
    const daten = mkdtempSync(join(tmpdir(), 'mail-bundle-daten-'));
    const p = Bun.spawn(['bun', bundle], { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', env: { PATH: process.env.PATH ?? '', PLUGIN_KONTEN: KONTEN, PLUGIN_DATEN: daten } });
    p.stdin.write('{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n');
    p.stdin.end();
    const [aus, err, exit] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    expect(exit).toBe(0);
    expect(aus).toContain('"posteingang"');
    expect(err).toContain('Wächter aus: Einstellung passwoerter fehlt');
    rmSync(daten, { recursive: true, force: true });
  });
});

describe('Quelltext', () => {
  test('kein Import aus dem Leitstand und kein SMTP-Transport', () => {
    const dir = join(import.meta.dir, '..');
    for (const f of readdirSync(dir).filter((n) => n.endsWith('.ts'))) {
      const q = readFileSync(join(dir, f), 'utf8');
      expect(q).not.toMatch(/from '\.\.\/(\.\.\/)?(gateway|domain|quellen|protokoll|pfade)/);
      expect(q).not.toMatch(/from 'nodemailer'/);
      expect(q).not.toMatch(/createTransport/);
    }
  });
});
