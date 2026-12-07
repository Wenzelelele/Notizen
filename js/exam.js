// Lernen auf einen Klausurtermin hin (kein DOM). Ein Fach = Ordner mit Termin (folder.exam = { date: 'JJJJ-MM-TT' });
// es gilt für alle Karteikarten und Quizfragen darin, auch in Unterordnern (z. B. im Karteikarten-Ordner des Fachs).
//
// - Planung rückwärts vom Termin: FSRS bestimmt weiter die Abstände, aber kein Abstand reicht über die Klausur hinaus –
//   was bis dahin sicher sitzt (Erinnerung am Klausurtag ≥ 90 %), kommt nicht mehr dran, alles andere rechtzeitig vorher.
// - Neue Karten werden gleichmäßig auf die Tage verteilt, mit 3 Tagen Puffer: dann ist alles mindestens einmal gelernt.
// - Endspurt (die letzten 2 Tage und der Klausurtag): alles, was am Klausurtag noch wackelt, schwächste zuerst.
// - Nach dem Klausurtag ist das Fach pausiert: zählt nirgends mehr als fällig.
// - Lernbeginn (folder.exam.start = 'JJJJ-MM-TT', optional): vorher kommen keine neuen Karten, nur Wiederholungen;
//   ab dann werden die Neuen auf die Tage bis zum Puffer verteilt.
// - Pausierte Karten (nb.suspended) zählen nirgends mit, bis man sie fortsetzt.
// - Tagesziel (folder.goal = { n } Fragen oder { min } Minuten): höchstens so viel am Tag; Wiederholungen zuerst,
//   die wackeligsten vorne, dann Neue. Was liegen bleibt, verteilt der Plan am nächsten Tag neu.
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
  const st = parseDate(folder.exam?.start), startIn = st != null && st < at ? Math.max(0, Math.round((st - dayStart(now)) / DAY)) : 0;
  return { folder, at, daysLeft, paused: daysLeft < 0, endspurt: daysLeft >= 0 && daysLeft <= ENDSPURT, start: st != null && st < at ? st : null, startIn };
}
export const fmtExamDate = at => new Date(at).toLocaleDateString('de-DE', { weekday: 'short', day: '2-digit', month: '2-digit' });
export const fmtDaysLeft = ex => (ex.daysLeft === 0 ? 'heute' : ex.daysLeft === 1 ? 'morgen' : `in ${ex.daysLeft} Tagen`);

// Tagesziel: nächster Ordner mit goal, von folderId aufwärts
export function goalOf(folders, folderId) {
  const byId = folders instanceof Map ? folders : new Map(folders.map(f => [f.id, f]));
  for (let f = byId.get(folderId), n = 0; f && n < 50; f = byId.get(f.parentId), n++) if (f.goal?.n || f.goal?.min) return f.goal;
  return null;
}
// Sekunden pro Frage/Karte (gemessen beim Lernen, je Gerät) – rechnet ein Minutenziel in eine Anzahl um
const PACE_KEY = 'notizen.pace';
export function pace() { try { const v = +localStorage.getItem(PACE_KEY); return v >= 3 && v <= 180 ? v : 20; } catch { return 20; } }
export function notePace(sec) {
  if (!(sec > 1)) return;
  const v = Math.min(120, sec), old = pace();
  try { localStorage.setItem(PACE_KEY, String(Math.round((old * 0.9 + v * 0.1) * 10) / 10)); } catch { /* egal */ }
}
export const goalCount = goal => (!goal ? Infinity : goal.n ? goal.n : Math.max(1, Math.round((goal.min * 60) / pace())));
export const fmtGoal = goal => (!goal ? '' : goal.n ? `${goal.n} pro Tag` : `${goal.min} Min. pro Tag`);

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
export const planGroup = (g, now = Date.now()) => planFor(g.items, g.ex, now, g.goal);
export function planFor(items, ex, now = Date.now(), goal = null) {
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
      quota = ex.startIn > 0 ? 0 // vor dem Lernbeginn nichts Neues
        : ex.daysLeft <= BUFFER ? fresh.length : Math.max(0, Math.ceil((fresh.length + newToday) / days) - newToday);
    } else {
      reviews = due;
      quota = Math.max(0, 20 - newToday); // ohne Termin wie bisher: bis zu 20 neue am Tag
    }
    news = fresh.slice(0, quota);
  }
  const forecast = ex && items.length ? items.reduce((s, it) => s + recallAt(it.srs, moment), 0) / items.length : null;
  // Tagesziel: was heute schon gelernt wurde, zählt mit; Wiederholungen vor Neuen
  const need = reviews.length + news.length, doneToday = seen.filter(it => (it.srs.last || 0) >= today).length;
  const limit = goalCount(goal), room = Math.max(0, limit - doneToday);
  if (need > room) {
    if (reviews.length > room) reviews = ex ? [...reviews].sort(weakFirst).slice(0, room) : reviews.slice(0, room);
    news = news.slice(0, room - reviews.length);
  }
  return { reviews, news, total: reviews.length + news.length, need, limit, doneToday, capped: need > room,
    newQuota: Math.min(quota, fresh.length), unseen: fresh.length, newToday, forecast, ex, goal };
}

// Vorschau bis zur Klausur (je Tag geschätzt): heute der Plan; danach die fälligen Wiederholungen – auch die, die
// durch das Lernen bis dahin neu entstehen (Abstände wachsen grob auf das Doppelte, Neue kommen nach 1, 3, 7 Tagen
// wieder) – plus der Anteil Neuer; Endspurt: alles, was dann noch wackelt. Mit Tagesziel höchstens so viel.
export function outlook(items, ex, now = Date.now(), goal = null, maxDays = 14) {
  if (!ex || ex.paused) return [];
  const today = dayStart(now), isNew = it => !it.srs || it.srs.state === 'new';
  const p = planFor(items, ex, now, goal), limit = goalCount(goal), moment = examMoment(ex);
  const L = ex.daysLeft, lastLearn = L - ENDSPURT - 1; // letzter Tag vor dem Endspurt
  const load = new Array(Math.max(1, L + 1)).fill(0);
  const chain = (day, gap) => { // Wiederholungen eines Elements ab day, Abstand wächst
    for (let d = day + gap, g = gap; d <= lastLearn; g = Math.max(g + 1, g * 2), d += g) load[d]++;
  };
  const dayOf = t => Math.max(0, Math.round((dayStart(t) - today) / DAY));
  for (const it of items) {
    if (isNew(it)) continue;
    const d = dayOf(it.srs.due), gap = Math.max(1, Math.round((it.srs.due - (it.srs.last || it.srs.due)) / DAY));
    if (d > 0 && d <= lastLearn) load[d]++;
    chain(d, gap * 2);
  }
  for (const it of p.news) chain(0, 1);
  let unseen = p.unseen - p.news.length;
  const seen = items.filter(it => !isNew(it));
  const out = [];
  for (let i = 0; i <= Math.min(L, maxDays); i++) {
    const d0 = new Date(today); d0.setDate(d0.getDate() + i);
    const left = L - i, phase = left === 0 ? 'exam' : left <= ENDSPURT ? 'end' : left <= BUFFER ? 'buffer' : 'learn';
    let n;
    if (i === 0) n = p.total;
    else if (phase === 'exam') n = 0;
    else if (phase === 'end') { n = seen.filter(it => recallAt(it.srs, moment) < 0.95).length + p.unseen; unseen = 0; } // bis dahin neu Gelerntes sitzt meist noch nicht sicher
    else {
      const neu = i < (ex.startIn || 0) ? 0 : phase === 'learn' ? Math.ceil(unseen / Math.max(1, left - BUFFER)) : unseen;
      unseen -= neu;
      for (let k = 0; k < neu; k++) chain(i, 1);
      n = load[i] + neu;
    }
    out.push({ at: d0.getTime(), n: Math.min(n, limit), over: n > limit, phase, left });
  }
  return out;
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
// Liefert [{ key, ex, goal, items }] – key = id des nächsten Ordners mit Termin oder Tagesziel, sonst null
// (alles ohne Termin und Ziel zusammen)
export function collect(folders, notebooks, rootIds = null, now = Date.now()) {
  const byId = new Map(folders.map(f => [f.id, f]));
  const groups = new Map(), keys = new Map();
  const keyOf = folderId => {
    if (!keys.has(folderId)) {
      let k = null;
      for (let f = byId.get(folderId), n = 0; f && n < 50; f = byId.get(f.parentId), n++) if (parseDate(f.exam?.date) != null || f.goal?.n || f.goal?.min) { k = f.id; break; }
      keys.set(folderId, k);
    }
    return keys.get(folderId);
  };
  const add = (folderId, item) => {
    if (rootIds && !rootIds.has(folderId)) return;
    const key = keyOf(folderId);
    let g = groups.get(key);
    if (!g) {
      const ex = key ? examOf(byId, key, now) : null;
      groups.set(key, g = { key, ex, goal: key ? goalOf(byId, key) : null, items: [], paused: !!ex?.paused });
    }
    if (g.paused) return; // nach der Klausur pausiert
    g.items.push(item);
  };
  for (const nb of notebooks) {
    if (nb.trashedAt || nb.suspended) continue; // im Papierkorb oder pausiert
    if (nb.kind === 'card' && nb.srs) add(nb.folderId || null, { kind: 'card', card: nb, srs: nb.srs, id: nb.id });
    else if (nb.kind === 'quiz') for (const q of nb.questions || []) add(nb.folderId || null, { kind: 'q', quiz: nb, q, srs: q.srs, id: nb.id + ':' + q.id });
  }
  return [...groups.values()].filter(g => !g.paused && g.items.length);
}
