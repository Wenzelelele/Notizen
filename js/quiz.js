// Quiz-Modus und Probeklausur. Fragen legt Claude über den Chat an (MCP: create_quiz), gespeichert als Notizbuch-
// Datensatz { kind: 'quiz', questions, attempts } – so läuft alles über den normalen Abgleich.
//   Frage: { id, type: mc|multi|tf|cloze|free, q, options, correct, truth, answer, explanation, points, topic, source, srs }
//   Durchgang (Probeklausur): { id, at, duration, answers: { [frage]: { given, points, feedback, by, needsGrade } }, score, max, grade, finished }
// Üben: Wiederholung nach FSRS je Frage (srs.js). Freitext bewertet die KI in der App (ai.js, mit API-Schlüssel),
// sonst man selbst – oder später Claude im Chat (read_quiz / grade_quiz).
import { store, uid } from './store.js';
import { h, icon, modal, toast, confirmDialog, progress } from './ui.js';
import { newSrs, rate } from './srs.js';
import { fold } from './find.js';
import { hasKey, gradeFree, aiSettingsDialog } from './ai.js';
import { openTutor } from './tutor.js';
import { examOf, capDue } from './exam.js';

export const isQuiz = nb => nb?.kind === 'quiz';
export const quizMax = quiz => (quiz.questions || []).reduce((s, q) => s + (q.points || 1), 0);
const NEW_PER_SESSION = 20;
const SOON = 20 * 6e4;
const TYPE_NAMES = { mc: 'Auswahl', multi: 'Mehrfachauswahl', tf: 'Richtig oder falsch?', cloze: 'Lückentext', free: 'Freitext' };

// Notenschlüssel: Standard wie in der Altklausur (≥90 % 1, ≥80 % 2, ≥70 % 3, ≥60 % 4, sonst 5); eigener als Text
export function gradeFor(f, scheme) {
  const steps = [...String(scheme || '').matchAll(/(\d+(?:[.,]\d+)?)\s*%\s*(?:→|:|=|->)?\s*([1-5](?:[.,]\d)?)/g)]
    .map(m => [Number(m[1].replace(',', '.')) / 100, m[2]]).sort((x, y) => y[0] - x[0]);
  for (const [min, g] of steps.length ? steps : [[0.9, '1'], [0.8, '2'], [0.7, '3'], [0.6, '4']]) if (f >= min - 1e-9) return g;
  return '5';
}
const half = v => Math.round(v * 2) / 2;
// replaceChildren würde null als Text „null“ einfügen – leere Teile weglassen
const fill = (el, ...kids) => el.replaceChildren(...kids.flat(Infinity).filter(k => k != null && k !== false));
const fmtP = v => String(v).replace('.', ',');

// ---------- Lückentext ----------
// „Beim [[Tiefziehen|Tiefzieh-Verfahren]] wird …“ → Teile mit Lücken (Alternativen mit |)
export function clozeParts(text) {
  const out = [];
  let at = 0;
  for (const m of text.matchAll(/\[\[([^\]]+)\]\]/g)) {
    if (m.index > at) out.push({ t: text.slice(at, m.index) });
    out.push({ gap: m[1].split('|').map(s => s.trim()).filter(Boolean) });
    at = m.index + m[0].length;
  }
  if (at < text.length) out.push({ t: text.slice(at) });
  return out;
}
const near = (a, b) => { // höchstens ein Tippfehler bei längeren Wörtern
  if (a === b) return true;
  if (Math.min(a.length, b.length) < 5 || Math.abs(a.length - b.length) > 1) return false;
  let i = 0, j = 0, d = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue; }
    if (++d > 1) return false;
    if (a.length > b.length) i++; else if (b.length > a.length) j++; else { i++; j++; }
  }
  return d + (a.length - i) + (b.length - j) <= 1;
};
const normAns = s => fold(String(s || '')).replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

// Automatische Bewertung: { points, ok } – ok: true/false/'part'; bei Freitext null (bewertet KI oder man selbst)
export function autoCheck(q, given) {
  const P = q.points || 1;
  if (q.type === 'free') return null;
  if (given == null || given === '' || (Array.isArray(given) && !given.length)) return { points: 0, ok: false };
  if (q.type === 'mc') { const ok = q.correct.includes(given); return { points: ok ? P : 0, ok }; }
  if (q.type === 'tf') { const ok = given === q.truth; return { points: ok ? P : 0, ok }; }
  if (q.type === 'multi') {
    const right = given.filter(i => q.correct.includes(i)).length, wrong = given.length - right;
    const f = Math.max(0, (right - wrong) / q.correct.length);
    return { points: half(P * f), ok: f === 1 ? true : f > 0 ? 'part' : false };
  }
  if (q.type === 'cloze') {
    const gaps = clozeParts(q.q).filter(p => p.gap);
    const hits = gaps.filter((g, i) => g.gap.some(a => near(normAns(a), normAns(given[i])))).length;
    return { points: half((P * hits) / gaps.length), ok: hits === gaps.length ? true : hits ? 'part' : false };
  }
  return { points: 0, ok: false };
}

// ---------- Eingabe einer Frage ----------
// Baut die Antwortfelder; get() liefert die Antwort, lock(result) zeigt richtig/falsch an
function answerUI(q, initial, onChange = () => {}) {
  let val = initial ?? (q.type === 'multi' || q.type === 'cloze' ? [] : null);
  const set = v => { val = v; onChange(v); };
  let el, lock;
  if (q.type === 'mc' || q.type === 'multi') {
    const btns = q.options.map((o, i) => h('button', { class: 'qz-opt', type: 'button', onclick: () => {
      if (q.type === 'mc') set(i); else set(val.includes(i) ? val.filter(x => x !== i) : [...val, i].sort((a, b) => a - b));
      draw();
    } }, h('span', { class: 'qz-mark' }, q.type === 'mc' ? '' : ''), h('span', { class: 'grow' }, o)));
    const draw = () => btns.forEach((b, i) => b.classList.toggle('on', q.type === 'mc' ? val === i : val.includes(i)));
    draw();
    el = h('div', { class: 'qz-opts' + (q.type === 'multi' ? ' multi' : '') }, btns,
      q.type === 'multi' ? h('p', { class: 'muted small' }, 'Mehrere Antworten können richtig sein.') : null);
    lock = () => btns.forEach((b, i) => {
      b.disabled = true;
      if (q.correct.includes(i)) b.classList.add('right');
      else if (q.type === 'mc' ? val === i : val.includes(i)) b.classList.add('wrong');
    });
  } else if (q.type === 'tf') {
    const mk = (v, l) => h('button', { class: 'qz-opt tf', type: 'button', onclick: () => { set(v); draw(); } }, l);
    const yes = mk(true, 'Richtig'), no = mk(false, 'Falsch');
    const draw = () => { yes.classList.toggle('on', val === true); no.classList.toggle('on', val === false); };
    draw();
    el = h('div', { class: 'qz-opts tf' }, yes, no);
    lock = () => {
      yes.disabled = no.disabled = true;
      (q.truth ? yes : no).classList.add('right');
      if (val != null && val !== q.truth) (val ? yes : no).classList.add('wrong');
    };
  } else if (q.type === 'cloze') {
    const parts = clozeParts(q.q);
    const inputs = [];
    el = h('div', { class: 'qz-cloze' }, parts.map(p => {
      if (!p.gap) return p.t;
      const i = inputs.length;
      const inp = h('input', { class: 'qz-gap', type: 'text', autocomplete: 'off', autocapitalize: 'off', spellcheck: false, value: val[i] || '',
        style: { width: Math.max(5, Math.max(...p.gap.map(a => a.length)) + 2) + 'ch' },
        oninput: e => { const v = [...val]; v[i] = e.target.value; set(v); } });
      inputs.push({ inp, gap: p.gap });
      return inp;
    }));
    lock = () => inputs.forEach(({ inp, gap }) => {
      inp.disabled = true;
      const ok = gap.some(a => near(normAns(a), normAns(inp.value)));
      inp.classList.add(ok ? 'right' : 'wrong');
      if (!ok) inp.after(h('span', { class: 'qz-fix' }, gap[0]));
    });
  } else {
    const ta = h('textarea', { class: 'input qz-free', rows: 6, placeholder: 'Deine Antwort …', value: val || '', oninput: e => set(e.target.value) });
    if (val) ta.value = val;
    el = h('div', {}, ta);
    lock = () => { ta.readOnly = true; };
  }
  return { el, get: () => val, lock };
}
// Fragetext: bei Lückentext steckt er in den Antwortfeldern
const questionText = q => (q.type === 'cloze' ? null : h('div', { class: 'qz-q' }, q.q));
const metaLine = (q, extra = '') => h('div', { class: 'qz-meta' }, [TYPE_NAMES[q.type], `${fmtP(q.points || 1)} P`, q.topic, extra].filter(Boolean).join(' · '));

// ---------- Helfer für eine Frage (Quiz-Ansicht und gemeinsame Lernrunde in review.js) ----------
const verdict = (ok, q, extra = '') => h('div', { class: 'qz-verdict ' + (ok === true ? 'ok' : ok === 'part' ? 'part' : 'bad') },
  ok === true ? 'Richtig' : ok === 'part' ? 'Teilweise richtig' : 'Leider falsch', extra ? ' · ' + extra : '');
const explain = q => (q.explanation ? h('p', { class: 'qz-expl' }, q.explanation) : null);
// getQuiz: liefert das aktuelle Quiz; returnTo: wohin „Zurück“ aus dem Skript führt (z. B. 'quiz/<id>', 'lernen/<fach>')
function helpers(getQuiz, returnTo) {
  // Folie zur Frage öffnen – „Zurück“ im Editor führt wieder hierher
  function openSource(q) {
    const s = q.source;
    if (!s?.noteId) return;
    try {
      sessionStorage.setItem('notizen.return:' + s.noteId, returnTo);
      sessionStorage.setItem('notizen.goto', JSON.stringify({ nb: s.noteId, page: s.page || 1 }));
    } catch { /* egal */ }
    location.hash = 'nb/' + s.noteId;
  }
  async function sourcePage(q) {
    const s = q.source;
    if (!s?.noteId) return null;
    const nb = await store.get('notebooks', s.noteId);
    const pid = nb?.pageIds?.[(s.page || 1) - 1];
    return pid ? await store.get('pages', pid) : null;
  }
  const tutorFor = async (q, given) => openTutor({
    page: await sourcePage(q),
    title: q.topic || getQuiz().title,
    question: `Frage aus meinem Quiz: ${q.type === 'cloze' ? q.q.replace(/\[\[([^\]|]+)[^\]]*\]\]/g, '___') : q.q}` +
      (q.options ? '\nOptionen: ' + q.options.join(' | ') : '') +
      (q.answer ? `\nMusterlösung: ${q.answer}` : '') +
      (given != null && given !== '' ? `\nMeine Antwort: ${typeof given === 'string' ? given : JSON.stringify(given)}` : '') +
      '\nErklär mir bitte, worum es geht und was die richtige Antwort ist.',
  });
  const extras = (q, given) => h('div', { class: 'qz-extras' },
    q.source?.noteId ? h('button', { class: 'btn sm', type: 'button', onclick: () => openSource(q) }, icon('book'), `Folie ansehen (S. ${q.source.page || 1})`) : null,
    h('button', { class: 'btn sm', type: 'button', onclick: () => (hasKey() ? tutorFor(q, given) : aiSettingsDialog()) }, icon('sparkle'), 'Tutor fragen'));
  async function slideTextOf(q) {
    try {
      const p = await sourcePage(q);
      if (!p) return '';
      const { docsFor } = await import('./find.js');
      return (await docsFor([p])).docs[0]?.raw || '';
    } catch { return ''; }
  }
  return { openSource, sourcePage, tutorFor, extras, slideTextOf };
}

// Eine Frage stellen, prüfen und bewerten. onGraded(g): 1 = falsch, 2 = teilweise, 3 = richtig; onNext(): weiter
export function askQuestion({ host, quiz, q, returnTo, onGraded, onNext, label = null }) {
  const { extras, slideTextOf } = helpers(() => quiz, returnTo);
  const ui = answerUI(q, null);
  const fb = h('div', { class: 'qz-feedback' });
  const foot = h('div', { class: 'qz-actions' }, h('button', { class: 'btn primary', type: 'button', onclick: check }, 'Prüfen'));
  let graded = false;
  const grade = g => { if (!graded) { graded = true; onGraded(g); } };
  fill(host, h('section', { class: 'qz-card' }, metaLine(q, label), questionText(q), ui.el, fb, foot));
  host.querySelector('input, textarea')?.focus({ preventScroll: true });
  const nextBtn = () => h('button', { class: 'btn primary', type: 'button', onclick: onNext }, 'Weiter');
  async function check() {
    const given = ui.get();
    if (q.type === 'free') { await checkFree(given); return; }
    const r = autoCheck(q, given);
    ui.lock();
    fill(fb, verdict(r.ok, q), explain(q), extras(q, given));
    grade(r.ok === true ? 3 : r.ok === 'part' ? 2 : 1);
    fill(foot, nextBtn());
  }
  async function checkFree(given) {
    ui.lock();
    fill(foot);
    const model = h('div', { class: 'qz-model' }, h('b', {}, 'Musterlösung: '), q.answer || '–');
    if (hasKey() && given?.trim()) {
      fill(fb, h('p', { class: 'muted' }, 'KI bewertet …'));
      try {
        const r = await gradeFree(q, given, await slideTextOf(q));
        const f = r.points / (q.points || 1);
        fill(fb, verdict(f >= 0.99 ? true : f > 0 ? 'part' : false, q, `${fmtP(r.points)}/${fmtP(q.points || 1)} P`),
          h('p', {}, r.feedback), model, explain(q), extras(q, given));
        grade(f >= 0.99 ? 3 : f >= 0.5 ? 2 : 1);
        fill(foot, nextBtn());
        return;
      } catch (err) { toast(err.message); }
    }
    // selbst einschätzen
    fill(fb, model, explain(q), extras(q, given), h('p', { class: 'muted small' }, 'Wie gut war deine Antwort?'));
    fill(foot,
      h('button', { class: 'btn', type: 'button', onclick: () => { grade(1); onNext(); } }, 'Nicht gewusst'),
      h('button', { class: 'btn', type: 'button', onclick: () => { grade(2); onNext(); } }, 'Teilweise'),
      h('button', { class: 'btn primary', type: 'button', onclick: () => { grade(3); onNext(); } }, 'Gewusst'));
  }
}

// ---------- Ansicht ----------
export async function showQuiz(root, id) {
  let quiz = await store.get('notebooks', id);
  if (!quiz || !isQuiz(quiz)) { location.hash = ''; return null; }
  for (const q of quiz.questions) q.srs ||= newSrs();
  quiz.attempts ||= [];
  const DRAFT = 'notizen.exam.' + quiz.id;
  const ex = examOf(await store.getAll('folders'), quiz.folderId); // Klausurtermin des Fachs (exam.js)
  const { openSource, extras, slideTextOf } = helpers(() => quiz, 'quiz/' + quiz.id);
  let alive = true, saveT = 0, timerT = 0;
  const titleEl = h('div', { class: 'ed-title' }, quiz.title);
  const rightEl = h('span', { class: 'page-label' });
  const bodyEl = h('div', { class: 'qz-body' });
  const wrap = h('div', { class: 'quiz' },
    h('header', { class: 'ed-top' },
      h('button', { class: 'ibtn', title: 'Zurück', 'aria-label': 'Zurück', onclick: () => back() }, icon('back')),
      titleEl, h('div', { class: 'grow' }), rightEl),
    h('div', { class: 'qz-scroll' }, bodyEl));
  fill(root, wrap);
  let backFn = null; // Zurück innerhalb des Quiz (z. B. vom Üben zur Übersicht)
  function back() { if (backFn) { const f = backFn; backFn = null; f(); } else location.hash = ''; }

  const save = (now = false) => {
    clearTimeout(saveT);
    const go = () => store.put('notebooks', quiz).catch(err => toast('Speichern fehlgeschlagen: ' + err.message));
    if (now) return go();
    saveT = setTimeout(go, 600);
  };
  // ---------- Übersicht ----------
  function overview() {
    clearInterval(timerT);
    rightEl.textContent = '';
    backFn = null;
    const now = Date.now(), qs = quiz.questions;
    const due = qs.filter(q => q.srs.state !== 'new' && q.srs.due <= now).length, fresh = qs.filter(q => q.srs.state === 'new').length;
    const max = quizMax(quiz);
    // Fortschritt je Thema: Anteil der Fragen, die zuletzt gewusst wurden (gelernt und nicht gerade falsch)
    const topics = new Map();
    for (const q of qs) {
      const t = q.topic || 'Ohne Thema', e = topics.get(t) || { n: 0, known: 0 };
      e.n++;
      if (q.srs.state === 'review') e.known++;
      topics.set(t, e);
    }
    let draft = null;
    try { draft = JSON.parse(localStorage.getItem(DRAFT)); } catch { /* egal */ }
    const done = quiz.attempts.filter(a => a.finished).slice().reverse();
    fill(bodyEl, 
      h('section', { class: 'qz-card' },
        h('h2', {}, quiz.title),
        h('p', { class: 'muted' }, `${qs.length} Fragen · ${fmtP(max)} Punkte${quiz.timeLimit ? ` · ${quiz.timeLimit} Minuten` : ''}${quiz.by === 'claude' ? ' · erstellt von Claude' : ''}`),
        h('div', { class: 'qz-actions' },
          quiz.exam ? null : h('button', { class: 'btn primary', type: 'button', onclick: () => practice() }, icon('learn'), due + fresh ? `Üben (${due ? due + ' fällig' : ''}${due && fresh ? ', ' : ''}${fresh ? Math.min(fresh, NEW_PER_SESSION) + ' neu' : ''})` : 'Üben (alles gelernt – trotzdem)'),
          draft ? h('button', { class: 'btn primary', type: 'button', onclick: () => exam(draft) }, icon('file'), 'Probeklausur fortsetzen')
            : h('button', { class: 'btn' + (quiz.exam ? ' primary' : ''), type: 'button', onclick: () => exam() }, icon('file'), 'Probeklausur starten'),
          quiz.exam ? h('button', { class: 'btn', type: 'button', onclick: () => practice() }, icon('learn'), 'Fragen einzeln üben') : null)),
      topics.size > 1 || !topics.has('Ohne Thema') ? h('section', { class: 'qz-card' },
        h('h3', { class: 'sec-title' }, 'Stand je Thema'),
        [...topics].map(([t, e]) => h('div', { class: 'qz-topic' },
          h('span', { class: 'grow' }, t), h('span', { class: 'muted small' }, `${e.known}/${e.n}`),
          h('div', { class: 'qz-bar' }, h('i', { style: { width: Math.round((e.known / e.n) * 100) + '%' } }))))) : null,
      done.length ? h('section', { class: 'qz-card' },
        h('h3', { class: 'sec-title' }, 'Probeklausuren'),
        done.slice(0, 8).map(a => h('button', { class: 'qz-attempt', type: 'button', onclick: () => result(a) },
          h('span', { class: 'grow' }, new Date(a.at).toLocaleString('de-DE', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })),
          Object.values(a.answers).some(v => v.needsGrade) ? h('span', { class: 'badge' }, 'zu bewerten') : null,
          h('b', {}, `${fmtP(a.score)}/${fmtP(a.max)} P`), h('span', { class: 'qz-grade' }, 'Note ' + a.grade)))) : null,
      h('p', { class: 'muted small qz-hint' }, 'Mehr Fragen oder eine neue Probeklausur: im Claude-Chat mit dem Notizen-Connector, z. B. „Erstelle 15 weitere Fragen zu Umformen für mein Quiz ', h('b', {}, quiz.title), '“.'));
  }

  // ---------- Üben ----------
  function practice() {
    const now = Date.now(), qs = quiz.questions;
    let queue = [
      ...qs.filter(q => q.srs.state !== 'new' && q.srs.due <= now).sort((a, b) => a.srs.due - b.srs.due),
      ...shuffle(qs.filter(q => q.srs.state === 'new')).slice(0, NEW_PER_SESSION),
    ];
    if (!queue.length) queue = shuffle([...qs]).slice(0, 15); // alles gelernt: freiwillige Runde
    let n = 0, right = 0;
    backFn = overview;
    const next = () => {
      if (!alive) return;
      const q = queue.shift();
      rightEl.textContent = queue.length ? `noch ${queue.length + 1}` : 'letzte';
      if (!q) {
        rightEl.textContent = '';
        fill(bodyEl, h('section', { class: 'qz-card qz-done' },
          h('h2', {}, 'Runde geschafft'),
          h('p', {}, `${right} von ${n} Fragen richtig.`),
          h('div', { class: 'qz-actions' }, h('button', { class: 'btn primary', type: 'button', onclick: overview }, 'Zur Übersicht'))));
        return;
      }
      ask(q);
    };
    function grade(q, g) { // 1 = falsch, 2 = teilweise, 3 = richtig
      q.srs = capDue(rate(q.srs, g), ex); // vor einer Klausur: rechtzeitig vorher wieder dran
      n++;
      if (g === 3) right++;
      if (q.srs.due - Date.now() < SOON) queue.push(q); // gleich nochmal in dieser Runde
      save();
    }
    const ask = q => askQuestion({ host: bodyEl, quiz, q, returnTo: 'quiz/' + quiz.id, onGraded: g => grade(q, g), onNext: next });
    next();
  }
  // ---------- Probeklausur ----------
  function exam(draft = null) {
    const qs = quiz.questions;
    const st = draft || { at: Date.now(), answers: {}, idx: 0 };
    const limit = quiz.timeLimit ? quiz.timeLimit * 6e4 : 0;
    let submitted = false; // vor dem ersten tick(): ist die Zeit schon um, wird sofort abgegeben
    const keep = () => { try { localStorage.setItem(DRAFT, JSON.stringify(st)); } catch { /* egal */ } };
    keep();
    // Zurück während der Klausur: erst fragen (bei „Nein“ bleibt der Schutz bestehen)
    backFn = (function again() { return async () => {
      if (await confirmDialog('Probeklausur unterbrechen?', 'Deine Antworten bleiben gespeichert – du kannst später weitermachen. Die Zeit läuft weiter.', 'Unterbrechen')) overview();
      else backFn = again();
    }; })();
    const tick = () => {
      if (!limit) { rightEl.textContent = `Frage ${st.idx + 1}/${qs.length}`; return; }
      const left = st.at + limit - Date.now();
      if (left <= 0) { clearInterval(timerT); toast('Zeit ist um – die Klausur wird abgegeben.'); submit(); return; }
      const m = Math.floor(left / 6e4), s = Math.floor((left % 6e4) / 1000);
      rightEl.textContent = `⏱ ${m}:${String(s).padStart(2, '0')}`;
      rightEl.classList.toggle('qz-late', left < 5 * 6e4);
    };
    clearInterval(timerT);
    timerT = setInterval(tick, 1000);
    tick();
    const show = () => {
      const q = qs[st.idx];
      const ui = answerUI(q, st.answers[q.id], v => { st.answers[q.id] = v; keep(); drawNav(); });
      const nav = h('div', { class: 'qz-nav' });
      const drawNav = () => fill(nav, ...qs.map((x, i) => {
        const v = st.answers[x.id];
        const done = v != null && v !== '' && !(Array.isArray(v) && !v.some(y => y !== '' && y != null));
        return h('button', { class: 'qz-dot' + (i === st.idx ? ' cur' : '') + (done ? ' done' : ''), type: 'button', title: `Frage ${i + 1}`, onclick: () => { st.idx = i; keep(); show(); } }, i + 1);
      }));
      drawNav();
      fill(bodyEl, nav, h('section', { class: 'qz-card' },
        h('div', { class: 'qz-meta' }, `Aufgabe ${st.idx + 1} von ${qs.length} · ${TYPE_NAMES[q.type]} · ${fmtP(q.points || 1)} P${q.topic ? ' · ' + q.topic : ''}`),
        questionText(q), ui.el,
        h('div', { class: 'qz-actions' },
          st.idx > 0 ? h('button', { class: 'btn', type: 'button', onclick: () => { st.idx--; keep(); show(); } }, 'Zurück') : null,
          h('div', { class: 'grow' }),
          st.idx < qs.length - 1 ? h('button', { class: 'btn primary', type: 'button', onclick: () => { st.idx++; keep(); show(); } }, 'Weiter')
            : h('button', { class: 'btn primary', type: 'button', onclick: async () => {
              const open = qs.filter(x => st.answers[x.id] == null || st.answers[x.id] === '').length;
              if (await confirmDialog('Abgeben?', open ? `${open} Aufgaben sind noch unbeantwortet.` : 'Alle Aufgaben beantwortet.', 'Abgeben')) submit();
            } }, 'Abgeben'))));
      tick();
      bodyEl.parentElement.scrollTop = 0;
    };
    async function submit() {
      if (submitted) return;
      submitted = true;
      clearInterval(timerT);
      rightEl.textContent = '';
      const at = { id: 'a' + uid(), at: st.at, duration: Date.now() - st.at, answers: {}, max: quizMax(quiz), finished: true };
      const free = [];
      for (const q of qs) {
        const given = st.answers[q.id] ?? null;
        const r = autoCheck(q, given);
        if (r) at.answers[q.id] = { given, points: r.points, by: 'auto' };
        else if (given == null || !String(given).trim()) at.answers[q.id] = { given: '', points: 0, by: 'auto' };
        else { at.answers[q.id] = { given, points: 0, needsGrade: true }; free.push(q); }
      }
      // Freitext: KI in der App, sonst selbst – oder später Claude
      if (free.length && hasKey()) {
        const pr = progress('Freitext-Antworten werden bewertet …');
        let k = 0;
        for (const q of free) {
          pr.set(`Antwort ${++k} von ${free.length}`, k / free.length);
          try {
            const r = await gradeFree(q, at.answers[q.id].given, await slideTextOf(q));
            Object.assign(at.answers[q.id], { points: r.points, feedback: r.feedback, by: 'KI' });
            delete at.answers[q.id].needsGrade;
          } catch (err) { toast(err.message); break; }
        }
        pr.close();
      }
      const still = free.filter(q => at.answers[q.id].needsGrade);
      if (still.length) await selfGrade(at, still);
      finish(at);
    }
    if (!submitted) show(); // Zeit schon beim Fortsetzen um: tick() hat bereits abgegeben
  }
  function selfGrade(at, list) {
    return new Promise(resolve => {
      backFn = () => resolve(); // Zurück = später bewerten lassen (der Durchgang bleibt erhalten)
      rightEl.textContent = '';
      const rows = list.map(q => {
        const v = at.answers[q.id];
        const max = q.points || 1;
        let pts = 0;
        const label = h('b', {}, `0/${fmtP(max)} P`);
        const step = d => { pts = Math.max(0, Math.min(max, pts + d)); label.textContent = `${fmtP(pts)}/${fmtP(max)} P`; v.points = pts; };
        return h('section', { class: 'qz-card' },
          metaLine(q), questionText(q),
          h('div', { class: 'qz-given' }, h('span', { class: 'muted small' }, 'Deine Antwort'), h('p', {}, v.given)),
          h('div', { class: 'qz-model' }, h('b', {}, 'Musterlösung: '), q.answer || '–'),
          h('div', { class: 'qz-step' }, h('button', { class: 'btn sm', type: 'button', onclick: () => step(-0.5) }, '−'), label, h('button', { class: 'btn sm', type: 'button', onclick: () => step(0.5) }, '+')));
      });
      fill(bodyEl, 
        h('section', { class: 'qz-card' }, h('h2', {}, 'Freitext selbst bewerten'),
          h('p', { class: 'muted' }, 'Vergleiche deine Antworten mit der Musterlösung und vergib Punkte. Oder lass sie später von Claude im Chat bewerten („Bewerte meine letzte Probeklausur …“).')),
        ...rows,
        h('div', { class: 'qz-actions' },
          h('button', { class: 'btn', type: 'button', onclick: () => resolve() }, 'Später von Claude bewerten lassen'),
          h('button', { class: 'btn primary', type: 'button', onclick: () => {
            for (const q of list) { const v = at.answers[q.id]; v.by = 'selbst'; delete v.needsGrade; }
            resolve();
          } }, 'Fertig')));
      bodyEl.parentElement.scrollTop = 0;
    });
  }
  function finish(at) {
    at.score = half(Object.values(at.answers).reduce((s, v) => s + (v.points || 0), 0));
    at.grade = gradeFor(at.score / Math.max(1, at.max), quiz.grading);
    quiz.attempts = [...quiz.attempts, at].slice(-20);
    // Ergebnisse fließen auch ins Üben ein: falsch Beantwortetes kommt bald wieder
    for (const q of quiz.questions) {
      const v = at.answers[q.id];
      if (!v || v.needsGrade) continue;
      const f = (v.points || 0) / (q.points || 1);
      q.srs = capDue(rate(q.srs, f >= 0.99 ? 3 : f >= 0.5 ? 2 : 1), ex);
    }
    try { localStorage.removeItem(DRAFT); } catch { /* egal */ }
    save(true);
    result(at);
  }

  // ---------- Ergebnis ----------
  function result(at) {
    clearInterval(timerT);
    rightEl.textContent = '';
    backFn = overview;
    const pct = Math.round((at.score / Math.max(1, at.max)) * 100);
    const topics = new Map();
    for (const q of quiz.questions) {
      const t = q.topic || 'Ohne Thema', e = topics.get(t) || { p: 0, max: 0 };
      e.p += at.answers[q.id]?.points || 0;
      e.max += q.points || 1;
      topics.set(t, e);
    }
    const weak = [...topics].filter(([, e]) => e.p / e.max < 0.6).map(([t]) => t).filter(t => t !== 'Ohne Thema');
    const pending = quiz.questions.filter(q => at.answers[q.id]?.needsGrade).length;
    fill(bodyEl, 
      h('section', { class: 'qz-card qz-result' },
        h('div', { class: 'qz-score' }, h('b', {}, `${fmtP(at.score)} / ${fmtP(at.max)}`), h('span', {}, `Punkte · ${pct} %`)),
        h('div', { class: 'qz-bignote' }, 'Note ', h('b', {}, at.grade)),
        pending ? h('p', { class: 'qz-pending' }, `${pending} Freitext-Antworten warten noch auf Bewertung – im Claude-Chat: „Bewerte meine letzte Probeklausur ${quiz.title}“. Bis dahin zählen sie 0 Punkte.`) : null,
        h('p', { class: 'muted small' }, `Bearbeitungszeit ${Math.round((at.duration || 0) / 6e4)} Min · ${new Date(at.at).toLocaleString('de-DE')}`),
        weak.length ? h('p', {}, h('b', {}, 'Wiederholen: '), weak.join(', ')) : null),
      topics.size > 1 ? h('section', { class: 'qz-card' }, h('h3', { class: 'sec-title' }, 'Je Thema'),
        [...topics].map(([t, e]) => h('div', { class: 'qz-topic' }, h('span', { class: 'grow' }, t), h('span', { class: 'muted small' }, `${fmtP(e.p)}/${fmtP(e.max)} P`),
          h('div', { class: 'qz-bar' + (e.p / e.max < 0.6 ? ' low' : '') }, h('i', { style: { width: Math.round((e.p / e.max) * 100) + '%' } }))))) : null,
      ...quiz.questions.map((q, i) => {
        const v = at.answers[q.id] || { given: null, points: 0 };
        const f = (v.points || 0) / (q.points || 1);
        const ui = answerUI(q, v.given);
        ui.lock();
        return h('section', { class: 'qz-card' },
          h('div', { class: 'qz-meta' }, `Aufgabe ${i + 1} · ${v.needsGrade ? 'noch nicht bewertet' : `${fmtP(v.points || 0)}/${fmtP(q.points || 1)} P`}${v.by && v.by !== 'auto' ? ` · bewertet: ${v.by}` : ''}`,
            h('span', { class: 'qz-dotres ' + (v.needsGrade ? 'wait' : f >= 0.99 ? 'ok' : f > 0 ? 'part' : 'bad') })),
          questionText(q), ui.el,
          v.feedback ? h('p', { class: 'qz-expl' }, v.feedback) : null,
          q.type === 'free' ? h('div', { class: 'qz-model' }, h('b', {}, 'Musterlösung: '), q.answer || '–') : null,
          explain(q), extras(q, v.given));
      }),
      h('div', { class: 'qz-actions' }, h('button', { class: 'btn primary', type: 'button', onclick: overview }, 'Zur Übersicht')));
    bodyEl.parentElement.scrollTop = 0;
  }

  overview();
  // Änderungen von Claude (z. B. neue Fragen, Bewertung) übernehmen, solange die Übersicht offen ist
  const { changes } = await import('./store.js');
  const onRemote = async e => {
    if (!alive || e.detail.kind !== 'notebooks' || e.detail.id !== quiz.id || !e.detail.remote) return;
    const fresh = await store.get('notebooks', quiz.id);
    if (!fresh) return;
    quiz = fresh;
    for (const q of quiz.questions) q.srs ||= newSrs();
    quiz.attempts ||= [];
    titleEl.textContent = quiz.title;
    if (!backFn) overview();
  };
  changes.addEventListener('change', onRemote);
  return async () => {
    alive = false;
    clearInterval(timerT);
    changes.removeEventListener('change', onRemote);
    if (saveT) { clearTimeout(saveT); await store.put('notebooks', quiz).catch(() => {}); }
  };
}

function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}
