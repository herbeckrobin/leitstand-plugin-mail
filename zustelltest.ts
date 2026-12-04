import type { ImapNachricht, Umschlag } from './imap.ts';
import type { Konto } from './werkzeuge.ts';

// Zustelltest (A-2888): der Server (mail-watch) schickt einmal am Tag eine Testmail an das Gmail-Konto. Ob sie ankommt,
// prüft das Plugin stündlich im Takt, nur lesend (Suche und Köpfe, kein Schreiben, Löschen oder Verschieben).
// Die Message-ID taugt nicht als Merkmal, der Versanddienst vergibt sie neu: Absender und Betreff entscheiden.

export const ZUSTELLTEST_ABSENDER = 'mail-watch@robinherbeck.com';
/** Ab diesem Alter der jüngsten Testmail meldet das Plugin eine Störung. */
export const ZUSTELLTEST_SCHWELLE_H = 26;
export const ZUSTELLTEST_KONTO = 'google';
export const ZUSTELLTEST_ORDNER = '[Gmail]/Alle Nachrichten';
export const ZUSTELLTEST_STELLE = 'mail.zustelltest';
export const ZUSTELLTEST_TAKT_MS = 60 * 60 * 1000;
export const ZUSTELLTEST_STAND_DATEI = 'zustelltest-stand.json';
const BETREFF = /^mail-watch Zustelltest mw[0-9a-f]{16}/;
const TAG_MS = 24 * 3600_000;
/** Suchfenster: SINCE kennt nur Tage, drei Tage decken die Schwelle samt Zeitzonenrand ab. */
const SUCHFENSTER_MS = 3 * TAG_MS;

/** Beides muss passen: Absender (Adresse, Groß und Klein egal) und Betreff-Muster. */
export function istTestmail(u: Umschlag | undefined): boolean {
  const von = u?.from?.some((a) => (a.address ?? '').trim().toLowerCase() === ZUSTELLTEST_ABSENDER) ?? false;
  return von && BETREFF.test((u?.subject ?? '').trim());
}

const zeitpunkt = (v: Date | string | undefined): number | null => {
  const t = v === undefined ? NaN : new Date(v).getTime();
  return Number.isNaN(t) ? null : t;
};

/** Eingangsdatum (internalDate) der jüngsten Testmail, null ohne passende. */
export function juengsteTestmail(mails: ImapNachricht[]): number | null {
  let beste: number | null = null;
  for (const m of mails) {
    if (!istTestmail(m.envelope)) continue;
    const t = zeitpunkt(m.internalDate);
    if (t !== null && (beste === null || t > beste)) beste = t;
  }
  return beste;
}

/** Aktion-Text für den Kern: Alter in Stunden oder "keine gefunden". Null, wenn die Testmail jung genug ist. */
export function zustelltestText(juengste: number | null, jetzt: number): string | null {
  if (juengste === null) return 'Zustelltest: keine Testmail von mail-watch gefunden';
  const alter = (jetzt - juengste) / 3600_000;
  if (alter <= ZUSTELLTEST_SCHWELLE_H) return null;
  return `Zustelltest: jüngste Testmail von mail-watch ist ${Math.floor(alter)} Stunden alt`;
}

/** Sucht im Gmail-Konto per FROM und SINCE und liefert das Eingangsdatum der jüngsten Testmail. Wirft bei IMAP-Fehlern und fehlendem Konto. */
export async function sucheZustelltest(konten: Konto[], jetzt: number): Promise<number | null> {
  const k = konten.find((x) => x.name === ZUSTELLTEST_KONTO);
  if (!k) throw new Error(`Konto ${ZUSTELLTEST_KONTO} fehlt`);
  const f = k.nichtBereit?.();
  if (f) throw new Error(f);
  return k.verbindung.mit(async (c) => {
    const lock = await c.getMailboxLock(ZUSTELLTEST_ORDNER);
    try {
      const uids = (await c.search({ from: ZUSTELLTEST_ABSENDER, since: new Date(jetzt - SUCHFENSTER_MS) }, { uid: true })) || [];
      const mails: ImapNachricht[] = [];
      if (uids.length) for await (const n of c.fetch(uids, { uid: true, envelope: true, internalDate: true }, { uid: true })) mails.push(n);
      return juengsteTestmail(mails);
    } finally {
      lock.release();
    }
  });
}
