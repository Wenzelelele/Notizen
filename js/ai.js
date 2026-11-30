// KI direkt in der App (Claude API): Freitext-Antworten bewerten und Tutor zur Folie.
// Optional – nur mit eigenem API-Schlüssel (console.anthropic.com), den der Nutzer in den KI-Einstellungen einträgt.
// Der Schlüssel bleibt auf diesem Gerät (localStorage, wird nicht abgeglichen). Quiz-Fragen erzeugt Claude dagegen
// über den Chat (MCP, js/claude.js) – das kostet nichts extra.
//
// Modell: Claude Haiku 5.5 – sehr günstig (Bewertung einer Antwort ≈ 0,05 Cent), für Bewertung und Erklärungen gut genug.
import { h, modal, toast, field } from './ui.js';

const KEY = 'notizen.ai';
export const MODEL = 'claude-haiku-5-5';
// Offizielles SDK als ES-Modul vom CDN (feste Version), erst beim ersten Gebrauch geladen
const SDK = 'https://cdn.jsdelivr.net/npm/@anthropic-ai/sdk@1.8.0/+esm';

function cfg() { try { return JSON.parse(localStorage.getItem(KEY)) || {}; } catch { return {}; } }
function setCfg(v) { try { localStorage.setItem(KEY, JSON.stringify({ ...cfg(), ...v })); } catch { /* egal */ } }
export const hasKey = () => !!cfg().key;

let sdkP = null;
async function sdk() {
  sdkP ??= import(SDK).catch(err => { sdkP = null; throw new Error('KI nicht erreichbar – Internetverbindung prüfen.'); });
  return (await sdkP).default;
}
let client = null, clientKey = null;
async function getClient() {
  const key = cfg().key;
  if (!key) throw new Error('Kein API-Schlüssel – in den KI-Einstellungen eintragen.');
  const Anthropic = await sdk();
  if (!client || clientKey !== key) {
    // Im Browser verlangt das SDK diese Freigabe: Der Schlüssel liegt hier ohnehin nur auf dem eigenen Gerät
    client = new Anthropic({ apiKey: key, dangerouslyAllowBrowser: true });
    clientKey = key;
  }
  return { client, Anthropic };
}
// Fehler verständlich machen (typisierte Fehlerklassen des SDK)
async function friendly(err) {
  const Anthropic = await sdk().catch(() => null);
  if (Anthropic) {
    if (err instanceof Anthropic.AuthenticationError) return new Error('Der API-Schlüssel stimmt nicht – in den KI-Einstellungen prüfen.');
    if (err instanceof Anthropic.PermissionDeniedError) return new Error('Der API-Schlüssel darf das nicht (Berechtigung).');
    if (err instanceof Anthropic.RateLimitError) return new Error('Zu viele Anfragen oder Guthaben/Limit erreicht – kurz warten bzw. in der Anthropic-Konsole prüfen.');
    if (err instanceof Anthropic.BadRequestError) return new Error('Anfrage abgelehnt: ' + err.message);
    if (err instanceof Anthropic.APIConnectionError) return new Error('Keine Verbindung zur KI – Internet prüfen.');
    if (err instanceof Anthropic.APIError) return new Error(`KI-Fehler (${err.status ?? '?'}): ${err.message}`);
  }
  return err instanceof Error ? err : new Error(String(err));
}
const textOf = res => res.content.filter(b => b.type === 'text').map(b => b.text).join('');

// ---------- Freitext bewerten ----------
const GRADE_SCHEMA = {
  type: 'object',
  properties: {
    points: { type: 'number', description: 'erreichte Punkte, in halben Punkten' },
    feedback: { type: 'string', description: 'kurz, auf Deutsch: was gut war und was fehlt' },
  },
  required: ['points', 'feedback'],
  additionalProperties: false,
};
// q: Frage der App (q.q, q.answer, q.points); given: Antwort des Nutzers; context: Folientext (optional)
export async function gradeFree(q, given, context = '') {
  const { client } = await getClient();
  try {
    const res = await client.messages.create({
      model: MODEL,
      max_tokens: 2000,
      output_config: { effort: 'low', format: { type: 'json_schema', schema: GRADE_SCHEMA } },
      system: 'Du bewertest Antworten in einer Hochschulklausur fair und knapp, wie ein Korrektor: Punkte nach der Musterlösung (Teilpunkte in halben Punkten), Inhalt zählt, nicht Formulierung oder Rechtschreibung. Feedback auf Deutsch in 1–3 Sätzen: was fehlt oder falsch ist.',
      messages: [{ role: 'user', content: [
        `Frage (${q.points || 1} Punkte): ${q.q}`,
        `Musterlösung: ${q.answer || '(keine)'}`,
        context ? `Auszug aus dem Skript:\n${context.slice(0, 6000)}` : '',
        `Antwort des Studenten: ${given?.trim() || '(leer)'}`,
      ].filter(Boolean).join('\n\n') }],
    });
    if (res.stop_reason === 'refusal') throw new Error('Die KI hat die Bewertung abgelehnt.');
    const out = JSON.parse(textOf(res));
    const max = q.points || 1;
    return { points: Math.max(0, Math.min(max, Math.round(Number(out.points) * 2) / 2)), feedback: String(out.feedback || '').trim() };
  } catch (err) { throw await friendly(err); }
}

// ---------- Tutor (Gespräch zu einer Folie) ----------
// messages: [{ role, content }] (Text); image: JPEG-Base64 der Folie für die erste Frage; onText(t): Text kommt Stück für Stück
export async function tutorReply({ slideText, image, messages, onText }) {
  const { client } = await getClient();
  const first = messages[0];
  const content = [
    ...(image ? [{ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: image } }] : []),
    { type: 'text', text: (slideText ? `Text der Folie:\n${slideText.slice(0, 8000)}\n\n` : '') + first.content },
  ];
  try {
    const stream = client.messages.stream({
      model: MODEL,
      max_tokens: 4000,
      output_config: { effort: 'low' },
      system: 'Du bist ein geduldiger Tutor für ein Ingenieurstudium. Der Student fragt zu einer Folie aus seinem Vorlesungsskript (Bild und Text unten). Erkläre auf Deutsch, verständlich und korrekt, mit Beispielen aus der Praxis, wo es hilft. Kurz halten (meist unter 200 Wörtern), keine Überschriften. Formeln mit Unicode (z. B. σ = F/A), kein LaTeX, kein Markdown außer Aufzählungen mit „–“.',
      messages: [{ role: 'user', content }, ...messages.slice(1)],
    });
    let all = '';
    for await (const ev of stream) {
      if (ev.type === 'content_block_delta' && ev.delta.type === 'text_delta') { all += ev.delta.text; onText?.(all); }
    }
    const fin = await stream.finalMessage();
    if (fin.stop_reason === 'refusal') throw new Error('Die KI hat die Antwort abgelehnt.');
    return all || textOf(fin);
  } catch (err) { throw await friendly(err); }
}

// ---------- Einstellungen ----------
export async function aiSettingsDialog() {
  const c = cfg();
  const input = h('input', { class: 'input', type: 'password', value: c.key || '', placeholder: 'sk-ant-…', autocomplete: 'off', spellcheck: false });
  const status = h('p', { class: 'muted small' });
  const test = async () => {
    setCfg({ key: input.value.trim() });
    status.textContent = 'Wird geprüft …';
    try {
      const { client } = await getClient();
      await client.messages.create({ model: MODEL, max_tokens: 50, output_config: { effort: 'low' }, messages: [{ role: 'user', content: 'Antworte nur mit: ok' }] });
      status.textContent = '✓ Schlüssel funktioniert.';
    } catch (err) { status.textContent = (await friendly(err)).message; }
  };
  const res = await modal({
    title: 'KI in der App (optional)',
    body: h('div', { class: 'help' },
      h('p', {}, 'Für Sofort-Bewertung von Freitext-Antworten und den Tutor zur Folie. Quiz-Fragen erstellt Claude über den Chat – dafür brauchst du hier nichts.'),
      h('ol', { class: 'small' },
        h('li', {}, 'Auf console.anthropic.com anmelden, unter „Billing“ ein kleines Guthaben aufladen und am besten ein monatliches Ausgabenlimit setzen.'),
        h('li', {}, 'Unter „API Keys“ einen Schlüssel erstellen und hier einfügen.')),
      field('API-Schlüssel', input),
      h('div', { class: 'row' }, h('button', { class: 'btn', type: 'button', onclick: test }, 'Schlüssel testen')),
      status,
      h('p', { class: 'muted small' }, `Modell: Claude Haiku 5.5. Kosten etwa 0,05 Cent je bewertete Antwort und 0,1–0,3 Cent je Tutor-Frage – ein Semester meist unter 1–2 €. Der Schlüssel bleibt nur auf diesem Gerät.`)),
    actions: [
      { label: 'Schlüssel entfernen', value: 'del' },
      { label: 'Abbrechen', value: null },
      { label: 'Speichern', value: 'save', primary: true },
    ],
  });
  if (res == null) setCfg({ key: c.key || '' }); // Abbrechen: auch ein nur getesteter Schlüssel wird verworfen
  if (res === 'save') { setCfg({ key: input.value.trim() }); toast(input.value.trim() ? 'KI-Schlüssel gespeichert' : 'Kein Schlüssel eingetragen'); }
  if (res === 'del') { setCfg({ key: '' }); client = null; toast('KI-Schlüssel entfernt'); }
}
