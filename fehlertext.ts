// Fehlertext aus einem imapflow-Fehler. imapflow wirft bei NO und BAD immer `Command failed` (imap-flow.js, settleRequest),
// den Grund trägt der Fehler getrennt: `responseText` (Text des Servers), `serverResponseCode` (Code in eckigen Klammern,
// zum Beispiel THROTTLED, OVERQUOTA, ALERT) und bei Microsoft `code` ETHROTTLE. Ohne diese Felder sieht die Session nur den Einheitssatz.

const MAX_GRUND = 300;

interface ImapFehler {
  message?: unknown;
  responseText?: unknown;
  serverResponseCode?: unknown;
  code?: unknown;
}

const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

/** Zugangsdaten und Adressen raus: der Servertext kann eine Adresse nennen (Gmail ALERT, Anmeldefehler). */
export function maskiere(s: string): string {
  return s
    .replace(/[^\s<>"'()]+@[^\s<>"'()]+/g, '<adresse>')
    .replace(/\b(pass(?:wort|word)?|token|secret|key)\s*[=:]\s*\S+/gi, '$1=<maskiert>')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Der Grund des Servers als `CODE Text`, maskiert und gekürzt. Leer, wenn der Fehler keinen trägt. */
export function serverGrund(e: unknown, max = MAX_GRUND): string {
  const x = (e ?? {}) as ImapFehler;
  const code = text(x.serverResponseCode).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40);
  const t = maskiere(text(x.responseText));
  const teile = [code ? `[${code}]` : '', t].filter(Boolean).join(' ');
  return teile.length > max ? `${teile.slice(0, max - 1)}…` : teile;
}

/** Drosselung: Code THROTTLED, imapflow-Code ETHROTTLE (Microsoft) oder die bekannten Gmail-Texte. */
export function istDrosselung(e: unknown): boolean {
  const x = (e ?? {}) as ImapFehler;
  if (text(x.code) === 'ETHROTTLE' || text(x.serverResponseCode).toUpperCase() === 'THROTTLED') return true;
  return /throttl|exceeded command or bandwidth limits|too many simultaneous connections|rate limit/i.test(`${text(x.responseText)} ${text(x.message)}`);
}

/** Text für die Session bei einem Fehler, der kein WerkzeugFehler ist. Höchstens `max` Zeichen. */
export function fehlerText(e: unknown, konto?: string, max = MAX_GRUND): string {
  if (!(e instanceof Error)) return 'Interner Fehler: unbekannt';
  const grund = serverGrund(e);
  if (istDrosselung(e)) {
    const wer = konto ? `das Konto ${maskiere(konto).slice(0, 40)}` : 'das Konto';
    return `Gmail drosselt ${wer}${grund ? `: ${grund}` : ''}. Später erneut versuchen.`.slice(0, max);
  }
  const kopf = maskiere(e.message).slice(0, 120);
  return `Interner Fehler: ${kopf}${grund ? ` ${grund}` : ''}`.slice(0, max);
}
