// Lernen auf einen Klausurtermin hin (kein DOM). Ein Fach = Ordner mit Termin (folder.exam = { date: 'JJJJ-MM-TT' });
// es gilt für alle Karteikarten und Quizfragen darin, auch in Unterordnern (z. B. im Karteikarten-Ordner des Fachs).
//
// - Planung rückwärts vom Termin: FSRS bestimmt weiter die Abstände, aber kein Abstand reicht über die Klausur hinaus –
//   was bis dahin sicher sitzt (Erinnerung am Klausurtag ≥ 90 %), kommt nicht mehr dran, alles andere rechtzeitig vorher.
// - Neue Karten werden gleichmäßig auf die Tage verteilt, mit 3 Tagen Puffer: dann ist alles mindestens einmal gelernt.
// - Endspurt (die letzten 2 Tage und der Klausurtag): alles, was am Klausurtag noch wackelt, schwächste zuerst.
// - Nach dem Klausurtag ist das Fach pausiert: zählt nirgends mehr als fällig.
import { retention } from './srs.js';

export const DAY = 864e5;
const BUFFER = 3;      // Tage vor der Klausur, ab denen nichts Neues mehr kommt
const ENDSPURT = 2;    // letzte Tage: alles Wackelige wiederholen
const SAFE = 0.9;      // so sicher soll eine Karte am Klausurtag sitzen
const REVIEW_MIN = 50; // Wiederholungen pro Tag mindestens (Rückstand wird darüber hinaus verteilt)

export const dayStart = (t = Date.now()) => { const d = new Date(t); return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime(); };
const parseDate = s => { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s || ''); return m ? new Date(+m[1], +m[2] - 1, +m[3]).getTime() : null; };

// Nächster Ordner mit Termin, von folderId aufwärts: { folder, at (Beginn des Klausurtags), daysLeft, paused, endspurt }
export function examOf(folders, folderId, now = Date.now()) {
  const byId = folders instanceof Map ? folders : new Map(folders.map(f => [f.id, f]));
  for (let f = byId.get(folderId), n = 0; f && n < 50; f = byId.get(f.parentId), n++) {
    const at = parseDate(f.exam?.date);
    if (at != null) return examInfo(f, at, now);
  }
  return null;
}
function examInfo(folder, at, now) {
  const daysLeft = Math.round((at - dayStart(now)) / DAY); // 0 = heute ist die Klausur
  return { folder, at, daysLeft, paused: daysLeft < 0, endspurt: daysLeft >= 0 && daysLeft <= ENDSPURT };
}
export const fmtExamDate = at => new Date(at).toLocaleDateString('de-DE', { weekday: 'short', day: '2-digit', month: '2-digit' });
export const fmtDaysLeft = ex => (ex.daysLeft === 0 ? 'heute' : ex.daysLeft === 1 ? 'morgen' : `in ${ex.daysLeft} Tagen`);

// Wie sicher sitzt etwas zum Zeitpunkt t (Mitte des Klausurtags)? Nie gelernt = 0
export const recallAt = (srs, t) => (!srs || srs.state === 'new' || !srs.last ? 0 : retention((t - srs.last) / DAY, srs.s || 0.1));
const examMoment = ex => ex.at + DAY / 2;

// Nach einer Bewertung: Termin so legen, dass vor der Klausur noch wiederholt wird – außer es sitzt sicher.
// Statt alles auf den letzten Tag zu legen: höchstens die halbe Restzeit (so nähern sich die Wiederholungen dem Termin).
export function capDue(srs, ex, now = Date.now()) {
  if (!ex || ex.paused) return srs;
  const final = ex.at - DAY; // Tag vor der Klausur
  if (srs.due <= final || final <= now) return srs;
  if (recallAt(srs, examMoment(ex)) >= SAFE) return srs; // sitzt bis zur Klausur
  const half = now + (final - now) / 2;
  return { ...srs, due: Math.max(Math.min(srs.due, half - now >= DAY ? half : final), now + 10 * 6e4) };
}

// Plan eines Fachs für heute. items: [{ srs, ... }] – Karteikarten und Quizfragen
export function planFor(items, ex, now = Date.now()) {
  const today = dayStart(now), isNew = it => !it.srs || it.srs.state === 'new';
  // Neue abwechselnd aus Karteikarten und Quizfragen (je in ihrer Reihenfolge), damit beides vorankommt
  const fresh = mix(items.filter(isNew));
  const seen = items.filter(it => !isNew(it));
  const newToday = seen.filter(it => (it.srs.first || 0) >= today).length;
  const moment = ex ? examMoment(ex) : 0;
  const weakFirst = (a, b) => recallAt(a.srs, moment) - recallAt(b.srs, moment);
  let reviews, news, quota = fresh.length;
  if (ex?.endspurt) {
    // Endspurt: alles Wackelige (heute noch nicht wiederholt) und was noch nie dran war
    reviews = seen.filter(it => it.srs.due <= now || (recallAt(it.srs, moment) < 0.95 && (it.srs.last || 0) < today)).sort(weakFirst);
    news = fresh;
  } else {
    const due = seen.filter(it => it.srs.due <= now).sort((a, b) => a.srs.due - b.srs.due);
    if (ex) {
      // Rückstand (z. B. nach ausgelassenen Tagen) auf die Tage bis zum Endspurt verteilen – die wackeligsten zuerst
      const cap = Math.max(REVIEW_MIN, Math.ceil(due.length / Math.max(1, ex.daysLeft - ENDSPURT)));
      reviews = due.length > cap ? [...due].sort(weakFirst).slice(0, cap) : due;
      const days = Math.max(1, ex.daysLeft - BUFFER);
      quota = ex.daysLeft <= BUFFER ? fresh.length : Math.max(0, Math.ceil((fresh.length + newToday) / days) - newToday);
    } else {
      reviews = due;
      quota = Math.max(0, 20 - newToday); // ohne Termin wie bisher: bis zu 20 neue am Tag
    }
    news = fresh.slice(0, quota);
  }
  const forecast = ex && items.length ? items.reduce((s, it) => s + recallAt(it.srs, moment), 0) / items.length : null;
  return { reviews, news, total: reviews.length + news.length, newQuota: Math.min(quota, fresh.length), unseen: fresh.length, newToday, forecast, ex };
}

function mix(list) {
  const a = list.filter(it => it.kind !== 'q'), b = list.filter(it => it.kind === 'q');
  if (!a.length || !b.length) return list;
  const out = [];
  let i = 0, j = 0;
  while (i < a.length || j < b.length) {
    if (j >= b.length || (i < a.length && i / a.length <= j / b.length)) out.push(a[i++]); else out.push(b[j++]);
  }
  return out;
}

// Fächer im Teilbaum (oder überall): Lernbares nach Fach gruppiert. notebooks: alle Notizbücher (Karten, Quiz).
// Liefert [{ key, ex, items }] – key = id des Ordners mit Termin, sonst null (alles ohne Termin zusammen)
export function collect(folders, notebooks, rootIds = null, now = Date.now()) {
  const byId = new Map(folders.map(f => [f.id, f]));
  const groups = new Map();
  const add = (folderId, item) => {
    if (rootIds && !rootIds.has(folderId)) return;
    const ex = examOf(byId, folderId, now);
    if (ex?.paused) return; // nach der Klausur pausiert
    const key = ex ? ex.folder.id : null;
    let g = groups.get(key);
    if (!g) groups.set(key, g = { key, ex, items: [] });
    g.items.push(item);
  };
  for (const nb of notebooks) {
    if (nb.kind === 'card' && nb.srs) add(nb.folderId || null, { kind: 'card', card: nb, srs: nb.srs, id: nb.id });
    else if (nb.kind === 'quiz') for (const q of nb.questions || []) add(nb.folderId || null, { kind: 'q', quiz: nb, q, srs: q.srs, id: nb.id + ':' + q.id });
  }
  return [...groups.values()];
}
