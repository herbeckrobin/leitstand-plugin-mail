import type { Absender } from './bau.ts';
import { imapFlow, ImapVerbindung, type ImapLike, type KontoZugang } from './imap.ts';
import { ImapZeit, standardZeit, type ZeitOrt } from './imapzeit.ts';
import type { Konto } from './werkzeuge.ts';

// Konten und Passwörter kommen aus den Einstellungen des Plugins (plugin.yml): `konten` ist eine JSON-Liste, `passwoerter`
// ein geheimes JSON-Objekt Kontoname -> Passwort. Fehlertexte nennen nur Schlüssel und Kontonamen, nie einen Wert.

export interface KontoKonfig {
  name: string;
  host: string;
  port: number;
  benutzer: string;
  /** Absenderadresse, Standard der Benutzer. */
  adresse: string;
  /** Eigener Anzeigename des Kontos. Fehlt er, greift die Einstellung `absender_name`, nie der Kontoname (A-2395). */
  anzeigename: string | null;
  loeschen: 'expunge' | 'papierkorb';
  /** false nimmt das Konto aus Nachhol-Zählung, Takt-Hinweis und mail.neu (Wächter startet nicht). Lesen und Entwürfe bleiben. Fehlt es, gilt true (A-3000). */
  nachholen: boolean;
}

type Umgebung = Record<string, string | undefined>;
type Ergebnis<T> = { ok: true; wert: T } | { ok: false; fehler: string };

const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);

/** Parst die Einstellung `konten`. Der Rohtext kommt nie in eine Fehlermeldung. */
export function leseKonten(env: Umgebung = process.env): Ergebnis<KontoKonfig[]> {
  const roh = env.PLUGIN_KONTEN;
  if (!roh) return { ok: true, wert: [] };
  let j: unknown;
  try {
    j = JSON.parse(roh);
  } catch {
    return { ok: false, fehler: 'Einstellung konten ist kein gültiges JSON' };
  }
  if (!Array.isArray(j)) return { ok: false, fehler: 'Einstellung konten muss eine Liste sein' };
  const konten: KontoKonfig[] = [];
  for (const [i, e] of j.entries()) {
    const o = (typeof e === 'object' && e !== null ? e : {}) as Record<string, unknown>;
    const name = text(o.name);
    const host = text(o.host);
    const benutzer = text(o.benutzer);
    if (!name || !host || !benutzer) return { ok: false, fehler: `Einstellung konten, Eintrag ${i + 1}: name, host und benutzer sind Pflicht` };
    const port = o.port === undefined ? 993 : o.port;
    if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) return { ok: false, fehler: `Konto ${name}: port ungültig` };
    if (o.loeschen !== undefined && o.loeschen !== 'expunge' && o.loeschen !== 'papierkorb') return { ok: false, fehler: `Konto ${name}: loeschen muss expunge oder papierkorb sein` };
    if (o.nachholen !== undefined && typeof o.nachholen !== 'boolean') return { ok: false, fehler: `Konto ${name}: nachholen muss true oder false sein` };
    if (konten.some((k) => k.name === name)) return { ok: false, fehler: `Konto ${name} steht doppelt in konten` };
    konten.push({ name, host, port, benutzer, adresse: text(o.adresse) ?? benutzer, anzeigename: text(o.anzeigename), loeschen: o.loeschen === 'papierkorb' ? 'papierkorb' : 'expunge', nachholen: o.nachholen !== false });
  }
  return { ok: true, wert: konten };
}

/** Parst die Einstellung `passwoerter`. Fehlt sie oder ist sie kaputt, hat kein Konto ein Passwort. */
export function lesePasswoerter(env: Umgebung = process.env): Ergebnis<Record<string, string>> {
  const roh = env.PLUGIN_PASSWOERTER;
  if (!roh) return { ok: false, fehler: 'Einstellung passwoerter fehlt' };
  let j: unknown;
  try {
    j = JSON.parse(roh);
  } catch {
    // Kein Teil des Rohtexts in die Meldung: ein Parsefehler zitiert sonst die Stelle, an der das Passwort steht.
    return { ok: false, fehler: 'Einstellung passwoerter ist kein gültiges JSON (erwartet: Objekt Kontoname -> Passwort)' };
  }
  if (typeof j !== 'object' || j === null || Array.isArray(j)) return { ok: false, fehler: 'Einstellung passwoerter muss ein Objekt Kontoname -> Passwort sein' };
  const aus: Record<string, string> = {};
  for (const [k, v] of Object.entries(j)) if (typeof v === 'string' && v) aus[k] = v;
  return { ok: true, wert: aus };
}

export function leseSignatur(env: Umgebung = process.env): { html: string; text: string } | null {
  const html = env.PLUGIN_SIGNATUR_HTML?.trim();
  const klar = env.PLUGIN_SIGNATUR_TEXT?.trim() ?? '';
  return html || klar ? { html: html ?? '', text: klar } : null;
}

export type ImapFabrik = (z: KontoZugang) => ImapLike;

/** Zählt die offenen Clients der gemeinsamen Verbindungen und schreibt je Öffnen und Schließen eine Zeile (Konto und Zahl, nie Zugangsdaten). */
export class VerbindungsZaehler {
  offen = 0;
  constructor(private log: (zeile: string) => void) {}
  fuer(konto: string): { offen(): void; zu(): void } {
    return {
      offen: () => {
        this.offen++;
        this.log(`IMAP ${konto}: Verbindung geöffnet, ${this.offen} offene Clients des Plugins`);
      },
      zu: () => {
        this.offen = Math.max(0, this.offen - 1);
        this.log(`IMAP ${konto}: Verbindung geschlossen, ${this.offen} offene Clients des Plugins`);
      },
    };
  }
}

/** Alles, was baueKonten aus der Umgebung liest. Ändert sich eines davon, müssen die Konten neu gebaut werden. */
const KONTEN_SCHLUESSEL = ['PLUGIN_KONTEN', 'PLUGIN_PASSWOERTER', 'PLUGIN_SIGNATUR_HTML', 'PLUGIN_SIGNATUR_TEXT', 'PLUGIN_ABSENDER_NAME', 'PLUGIN_IMAP_ZEITLIMIT_SEK'] as const;

/** Fingerabdruck der Einstellungen. Bleibt im Speicher, kommt nie in ein Log (enthält Passwörter). */
export const kontenAbdruck = (env: Umgebung): string => JSON.stringify(KONTEN_SCHLUESSEL.map((k) => env[k] ?? null));

/**
 * Baut die Konten einmal und gibt bei jedem Aufruf dieselben zurück (A-3006). Vorher baute jeder Werkzeugaufruf neue
 * ImapVerbindungen, die alten blieben bis zum Leerlauf-Timer offen, Gmail lehnte ab 15 gleichzeitigen Verbindungen ab.
 * Ändern sich die Einstellungen, entstehen neue Konten, die alten schließen nach ihrer laufenden Operation.
 */
export function teileKonten(env: Umgebung = process.env, fabrik: ImapFabrik = imapFlow, zaehler?: VerbindungsZaehler): () => Konto[] {
  let stand: { abdruck: string; konten: Konto[] } | null = null;
  return () => {
    const abdruck = kontenAbdruck(env);
    if (stand?.abdruck === abdruck) return stand.konten;
    for (const k of stand?.konten ?? []) void k.verbindung.beende().catch(() => {});
    stand = { abdruck, konten: baueKonten(env, fabrik, undefined, zaehler) };
    return stand.konten;
  };
}

/** Die Konten für die Werkzeuge. Ein Konto ohne Passwort ist nicht bereit und sagt es beim Aufruf. */
export function baueKonten(env: Umgebung = process.env, fabrik: ImapFabrik = imapFlow, zeitOrt: ZeitOrt = standardZeit(env), zaehler?: VerbindungsZaehler): Konto[] {
  const k = leseKonten(env);
  const p = lesePasswoerter(env);
  const sig = leseSignatur(env);
  const klartext = sig?.text ?? '';
  const absenderName = text(env.PLUGIN_ABSENDER_NAME);
  const liste = k.ok ? k.wert : [];
  return liste.map((c) => {
    const pass = p.ok ? p.wert[c.name] : undefined;
    const neu = (): ImapLike => {
      if (!pass) throw new Error(`Kein Passwort für Konto ${c.name}`);
      return fabrik({ host: c.host, port: c.port, user: c.benutzer, pass });
    };
    const absender: Absender = {
      // Der Kontoname ("mailcow") ist ein interner Schlüssel und steht nie im From (A-2395).
      name: c.anzeigename ?? absenderName ?? '',
      adresse: c.adresse,
      signatur: klartext,
      // Nur Text gesetzt: kein HTML-Teil, signaturTeil baut HTML aus dem Text.
      signaturHtml: sig?.html ? () => ({ html: sig.html, text: sig.text, bilder: [] }) : undefined,
    };
    const zeit = new ImapZeit(zeitOrt, c.name);
    return {
      name: c.name,
      absender,
      loeschen: c.loeschen,
      nachholen: c.nachholen,
      verbindung: new ImapVerbindung(neu, undefined, zeit, zaehler?.fuer(c.name) ?? null),
      // Eigene Verbindung für nachhol_zaehle: dieselbe Grenze, bei Abbruch wird sie hart geschlossen.
      neuerClient: () => {
        const roh = neu();
        return zeit.umhuelle(roh, () => (roh.close ? roh.close() : void roh.logout().catch(() => {})));
      },
      nichtBereit: () => (pass ? null : p.ok ? `Kein Passwort für Konto ${c.name} in der Einstellung passwoerter` : p.fehler),
    };
  });
}
