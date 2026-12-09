// Lernmodus: Karteikarten und Quizfragen eines Ordners (inkl. Unterordner) oder aller Ordner abfragen.
// Ablauf je Karte: Vorderseite → „Antwort zeigen“ → Rückseite → Bewertung (FSRS bestimmt den nächsten Termin).
// Quizfragen werden beantwortet und geprüft (quiz.js). Hat das Fach einen Klausurtermin, gilt dessen Tagesplan (exam.js):
// fällige Wiederholungen + die Neuen für heute, im Endspurt alles Wackelige; nach der Klausur ist das Fach pausiert.
import { store } from './store.js';
import { h, icon, toast, confirmDialog, promptText } from './ui.js';
import { isCard, renderPage, subtree, renderOcclusion, loadOcclusionImage, trashCard, TRASH_DAYS } from './cards.js';
const LOG_MAX = 50; // Bewertungen je Karte im Verlauf (nb.log)
import { preview, rate, newSrs, GRADES, fmtInterval } from './srs.js';
import { collect, planGroup, capDue, fmtDaysLeft, notePace } from './exam.js';
import { askQuestion } from './quiz.js';
import { strokeBBox } from './ink.js';
import { isCardsOnly } from './sync.js';

let shownAt = 0;
const SOON = 20 * 6e4;      // Karten, die innerhalb von 20 Min wieder dran sind, bleiben in der Runde

// Schmaler Bildschirm (Handy hochkant): Karten groß zeigen – reine Textkarten als Text, sonst nur der beschriebene
// Bereich der Karte (Karten sind quer, auf dem Handy wären sie sonst winzig)
const NARROW = 640;
const textOnly = p => !p.bg && !(p.strokes || []).length && !(p.images || []).length && (p.texts || []).some(t => String(t.text || '').trim());
function contentBox(p) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  const add = (x, y, w, hh) => { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x + w); y1 = Math.max(y1, y + hh); };
  for (const s of p.strokes || []) { const b = strokeBBox(s); add(b.x, b.y, b.w, b.h); }
  for (const im of p.images || []) add(im.x, im.y, im.w, im.h);
  for (const t of p.texts || []) {
    const size = t.size || 16, w = t.w || 400, per = Math.max(8, Math.floor(w / (size * 0.52)));
    const lines = String(t.text || '').split('\n').reduce((n, l) => n + Math.max(1, Math.ceil(l.length / per)), 0);
    add(t.x, t.y, w, lines * size * 1.3);
  }
  if (!Number.isFinite(x0)) return null;
  const m = 24;
  x0 = Math.max(0, x0 - m); y0 = Math.max(0, y0 - m); x1 = Math.min(p.w, x1 + m); y1 = Math.min(p.h, y1 + m);
  const w = x1 - x0, hh = y1 - y0;
  if (w < 40 || hh < 30) return null;
  if (w > p.w * 0.9 && hh > p.h * 0.9) return null; // schon fast ganz voll
  return { x: x0, y: y0, w, h: hh };
}
function textSide(p) {
  const texts = [...(p.texts || [])].filter(t => String(t.text || '').trim()).sort((a, b) => a.y - b.y || a.x - b.x);
  return h('div', { class: 'rv-side rv-text' }, texts.map(t => h('div', {
    class: 'rv-t', style: { color: t.color && t.color !== '#1c1c1e' ? t.color : '', fontSize: Math.round(Math.max(18, Math.min(30, (t.size || 32) * 0.62))) + 'px' },
  }, t.text)));
}

export async function showReview(root, folderId) {
  const [folders, all, cardsOnly] = await Promise.all([store.getAll('folders'), store.getAll('notebooks'), isCardsOnly()]);
  const notebooks = all.filter(n => !n.trashedAt); // Papierkorb
  const ids = subtree(folders, folderId);
  const folder = folders.find(f => f.id === folderId);
  // Lernbares nach Fach (je Klausurtermin ein Plan); Karteikarten und Quizfragen gemeinsam
  const groups = collect(folders, notebooks, ids);
  const items = groups.flatMap(g => g.items.map(it => Object.assign(it, { ex: g.ex })));
  const plans = groups.map(g => planGroup(g));
  const queue = [
    ...plans.flatMap(p => p.reviews),
    ...plans.flatMap(p => p.news), // Reihenfolge aus dem Plan (Karten und Quizfragen abwechselnd)
  ];
  const exams = groups.filter(g => g.ex).map(g => g.ex);
  const examNote = exams.length === 1 ? ` · Klausur ${fmtDaysLeft(exams[0])}${exams[0].endspurt ? ' · Endspurt' : ''}` : '';
  let total = queue.length;
  let done = 0, again = 0, current = null, revealed = false, alive = true, busy = false;
  let last = null; // letzte Bewertung, zum Zurücknehmen: { card, srs (vorher), requeued, done, again }

  const progressEl = h('span', { class: 'page-label' });
  const cardEl = h('div', { class: 'rv-card' });
  const footEl = h('div', { class: 'rv-foot' });
  const back = () => { location.hash = ''; };
  const undoBtn = h('button', { class: 'ibtn', title: 'Letzte Bewertung zurücknehmen', 'aria-label': 'Letzte Bewertung zurücknehmen', onclick: () => undoGrade() }, icon('undo'));
  undoBtn.disabled = true;
  // „Nicht verstanden“: Karte markieren (nb.flag = { at, note }) – Claude holt sie mit get_flagged_cards und
  // schreibt mit resolve_flag eine Erklärung (nb.explain), die hier unter der Antwort erscheint
  const flagBtn = h('button', { class: 'ibtn rv-flagbtn', title: 'Nicht verstanden – Claude soll es erklären', 'aria-label': 'Nicht verstanden', onclick: () => toggleFlag() }, icon('help'));
  const delBtn = h('button', { class: 'ibtn', title: 'Karte löschen', 'aria-label': 'Karte löschen', onclick: () => removeCard() }, icon('trash'));
  const wrap = h('div', { class: 'review' },
    h('header', { class: 'ed-top' },
      h('button', { class: 'ibtn', title: 'Zurück', 'aria-label': 'Zurück', onclick: back }, icon('back')),
      h('div', { class: 'ed-title' }, 'Lernen' + (folder ? ': ' + folder.name : '') + examNote),
      h('div', { class: 'grow' }), progressEl, undoBtn,
      flagBtn, delBtn,
      h('button', { class: 'ibtn', title: 'Karte bearbeiten', 'aria-label': 'Karte bearbeiten', onclick: () => current?.card && open(current.card.id, !!current.card.occl) }, icon('edit'))),
    h('div', { class: 'rv-body' }, cardEl), footEl);
  root.replaceChildren(wrap);

  // Karte zum Bearbeiten oder ihre Quelle öffnen – „Zurück“ führt wieder hierher
  function open(id, occl) {
    try { sessionStorage.setItem('notizen.return:' + id, location.hash.slice(1)); } catch { /* egal */ }
    location.hash = (occl ? 'abdecken/' : 'nb/') + id;
  }

  const sideWidth = () => Math.min(cardEl.clientWidth || 600, 900);
  const blank = () => h('p', {}, '(leer)');
  async function side(page) {
    const w = sideWidth(), dpr = window.devicePixelRatio || 1;
    if (w < NARROW) {
      if (textOnly(page)) return textSide(page);
      const region = contentBox(page);
      if (region) {
        const c = await renderPage(page, { scale: (w * dpr) / region.w, region });
        c.style.width = w + 'px';
        c.className = 'rv-side';
        return c;
      }
    }
    const c = await renderPage(page, { scale: (w * dpr) / page.w });
    c.style.width = w + 'px';
    c.className = 'rv-side';
    return c;
  }
  // Abdeck-Karte: dasselbe Bild, einmal mit verdecktem und einmal mit aufgedecktem Bereich
  async function occlSide(card, bitmap, reveal) {
    const c = await renderOcclusion(card.occl, { reveal, width: sideWidth(), dpr: window.devicePixelRatio || 1, bitmap });
    c.className = 'rv-side';
    // Beschriftungen (von Claude): beim Aufdecken als Text darunter
    const o = card.occl, labels = !reveal ? [] : o.masks.filter(m => m.label && (o.target === '*' || m.id === o.target)).map(m => m.label);
    if (!labels.length) return c;
    return h('div', {}, c, h('div', { class: 'rv-occl-label' }, labels.length === 1 ? labels[0] : labels.map((l, i) => `${i + 1}. ${l}`).join('\n')));
  }

  // Seiten im Voraus zeichnen: die Rückseite der aktuellen Karte (während man über die Frage nachdenkt) und die
  // Vorderseite der nächsten. So wechselt die Karte ohne Wartezeit und ohne „Wird geladen …“ dazwischen.
  const prep = new Map(); // Karten-id → { front, back?, makeBack(), close() }
  function prepare(card, withBack) {
    let e = prep.get(card.id);
    if (!e) {
      if (card.occl) {
        const bmp = loadOcclusionImage(card.occl);
        e = {
          front: bmp.then(b => occlSide(card, b, false)),
          makeBack: () => bmp.then(b => occlSide(card, b, true)),
          close: () => bmp.then(b => b?.close?.()).catch(() => {}),
        };
      } else {
        const pages = store.pagesOf(card);
        e = {
          front: pages.then(ps => (ps[0] ? side(ps[0]) : blank())),
          makeBack: () => pages.then(ps => (ps[1] ? side(ps[1]) : blank())),
          close: () => {},
        };
      }
      e.front.catch(() => {}); // Fehler meldet show()
      prep.set(card.id, e);
    }
    if (withBack && !e.back) { e.back = e.front.then(() => e.makeBack()); e.back.catch(() => {}); } // erst die Frage, dann die Antwort
    return e;
  }
  function discard(id) {
    const e = prep.get(id);
    if (!e) return;
    prep.delete(id);
    Promise.allSettled([e.front, e.back]).then(() => e.close()); // Bild erst freigeben, wenn nichts mehr daran zeichnet
  }

  async function show() {
    if (!alive) return;
    progressEl.textContent = `${Math.min(done + 1, total)} / ${total}`;
    current = queue.shift();
    shownAt = Date.now();
    revealed = false;
    delBtn.hidden = flagBtn.hidden = !current?.card; // Quizfragen löscht man im Quiz
    flagBtn.classList.toggle('on', !!current?.card?.flag);
    if (!current) return finish();
    if (current.kind === 'q') return showQuestion(current);
    if (cardEl.querySelector('.qz-card')) cardEl.replaceChildren(); // vorige Quizfrage nicht stehen lassen (Tipp darauf deckte sonst schon auf)
    const c = current.card, e = prepare(c, true);
    for (const b of footEl.querySelectorAll('button')) b.disabled = true; // Knöpfe der vorigen Karte
    // Hinweis nur, wenn es wirklich dauert (sonst flackert er bei jedem Kartenwechsel)
    const wait = setTimeout(() => { if (alive && current === c) cardEl.replaceChildren(h('div', { class: 'muted small' }, 'Wird geladen …')); }, 300);
    let front;
    try { front = await e.front; } catch (err) { console.error(err); front = h('p', {}, 'Diese Karte konnte nicht geladen werden.'); }
    clearTimeout(wait);
    if (!alive || current?.card !== c) return; // Lernmodus verlassen oder Bewertung zurückgenommen
    const src = cardsOnly ? null : c.source?.noteId; // Handy (nur Karteikarten): die Skripte sind nicht hier
    cardEl.replaceChildren(h('div', { class: 'rv-label' }, c.occl ? 'Was ist hier verdeckt?' : 'Frage'), front);
    cardEl.parentElement.scrollTop = 0;
    footEl.replaceChildren(...[ // replaceChildren(null) schriebe „null“ hin
      src ? h('button', { class: 'btn', onclick: () => open(src) }, icon('book'), 'Im Skript zeigen') : null,
      h('button', { class: 'btn primary rv-show', onclick: reveal }, 'Antwort zeigen')].filter(Boolean));
    if (queue[0]?.card) prepare(queue[0].card, false);
  }

  async function toggleFlag() {
    const it = current, c = it?.card;
    if (!c || busy) return;
    if (c.flag) {
      delete c.flag;
      await store.put('notebooks', c);
      flagBtn.classList.remove('on');
      toast('Markierung „Nicht verstanden“ entfernt');
      return;
    }
    const note = await promptText('Nicht verstanden – was ist unklar? (optional)', '', 'z. B. Warum ist das so?');
    if (note == null || !alive || current !== it) return;
    c.flag = { at: Date.now(), ...(note.trim() ? { note: note.trim().slice(0, 500) } : {}) };
    await store.put('notebooks', c);
    flagBtn.classList.add('on');
    toast('Markiert – bitte Claude: „Erklär mir meine unklaren Karten“');
  }

  // Karte, die gerade dran ist, löschen (z. B. doppelt oder falsch angelegt) – danach geht es mit der nächsten weiter
  async function removeCard() {
    const it = current, c = it?.card;
    if (!c || busy) return;
    if (!(await confirmDialog('Karte löschen?', `Die Karte kommt in den Papierkorb (⋯ in der Übersicht) und lässt sich ${TRASH_DAYS} Tage lang wiederherstellen.`, 'Löschen', true))) return;
    if (!alive || current !== it) return;
    busy = true;
    try {
      await trashCard(c);
      discard(c.id);
      for (let i = queue.length - 1; i >= 0; i--) if (queue[i].card?.id === c.id) queue.splice(i, 1);
      if (last?.it?.card?.id === c.id) { last = null; undoBtn.disabled = true; }
      for (const list of [items, ...groups.map(g => g.items)]) { const k = list.indexOf(it); if (k >= 0) list.splice(k, 1); }
      total = Math.max(done, total - 1);
      toast('Karte im Papierkorb');
    } catch (err) {
      console.error(err);
      toast('Löschen fehlgeschlagen: ' + err.message);
      return;
    } finally { busy = false; }
    show();
  }

  // Quizfrage in der Lernrunde: beantworten, prüfen, Bewertung wie bei Karten (1 falsch, 2 teilweise, 3 richtig)
  function showQuestion(it) {
    undoBtn.disabled = true;
    last = null;
    footEl.replaceChildren();
    askQuestion({ host: cardEl, quiz: it.quiz, q: it.q, returnTo: location.hash.slice(1), label: it.quiz.title,
      onGraded: g => {
        notePace((Date.now() - shownAt) / 1000);
        it.q.srs = it.srs = capDue(rate(it.q.srs || newSrs(), g), it.ex); // neue Fragen von Claude haben noch keinen Lernstand
        saveQuiz(it.quiz);
        if (g === 1) again++;
        if (it.srs.due - Date.now() < SOON) queue.push(it); else done++;
      },
      onNext: () => show() });
    cardEl.parentElement.scrollTop = 0;
    if (queue[0]?.card) prepare(queue[0].card, false);
  }
  const quizSave = new Map();
  function saveQuiz(quiz) {
    clearTimeout(quizSave.get(quiz.id));
    quizSave.set(quiz.id, setTimeout(() => { quizSave.delete(quiz.id); store.put('notebooks', quiz).catch(err => toast('Speichern fehlgeschlagen: ' + err.message)); }, 500));
  }

  async function reveal() {
    if (!current?.card || revealed) return;
    revealed = true;
    const it = current, c = it.card;
    let answer;
    try { answer = await prepare(c, true).back; } catch (err) { console.error(err); answer = h('p', {}, 'Die Antwort konnte nicht geladen werden.'); }
    if (!alive || current !== it) return;
    if (c.occl) cardEl.replaceChildren(h('div', { class: 'rv-label' }, 'Antwort'), answer); // Bereich aufdecken (an derselben Stelle)
    else cardEl.append(h('div', { class: 'rv-label' }, 'Antwort'), answer);
    if (c.explain?.text) cardEl.append(h('div', { class: 'rv-explain' }, h('div', { class: 'rv-explain-h' }, icon('sparkle'), 'Erklärung von Claude'), h('div', {}, c.explain.text)));
    const options = preview(c.srs);
    footEl.replaceChildren(...GRADES.map(([g, label]) =>
      h('button', { class: 'btn rv-grade g' + g, onclick: () => grade(g, options[g - 1]) },
        h('b', {}, label), h('span', { class: 'small' }, fmtInterval(options[g - 1].due - Date.now())))));
    cardEl.lastElementChild?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  async function grade(g, srs) {
    const it = current, c = it?.card;
    if (!c || busy) return;
    busy = true;
    try {
      notePace((Date.now() - shownAt) / 1000); // Tempo merken (Minutenziel → Anzahl)
      last = { it, srs: c.srs, log: c.log, requeued: false, done, again };
      c.srs = it.srs = capDue(srs, it.ex); // vor einer Klausur: rechtzeitig vorher wieder dran
      // Verlauf (für Claude: get_review_stats): [Zeitpunkt, Bewertung 1–4, Sekunden bis zur Bewertung], höchstens 50
      c.log = [...(c.log || []), [Date.now(), g, Math.round((Date.now() - shownAt) / 1000)]].slice(-LOG_MAX);
      await store.put('notebooks', c);
      if (g === 1) again++;
      if (c.srs.due - Date.now() < SOON) { queue.push(it); last.requeued = true; } // kommt in dieser Runde nochmal
      else { done++; discard(c.id); }
      undoBtn.disabled = false;
    } finally { busy = false; }
    show();
  }

  // Verdrückt? Die letzte Bewertung zurücknehmen: Die Karte bekommt ihren Lernstand von vorher und wird nochmal gezeigt.
  async function undoGrade() {
    if (!last || busy) return;
    busy = true;
    const u = last;
    last = null;
    undoBtn.disabled = true;
    try {
      u.it.card.srs = u.it.srs = u.srs;
      if (u.log) u.it.card.log = u.log; else delete u.it.card.log;
      await store.put('notebooks', u.it.card);
      if (u.requeued) { const i = queue.lastIndexOf(u.it); if (i >= 0) queue.splice(i, 1); }
      done = u.done;
      again = u.again;
      if (current && current !== u.it) queue.unshift(current); // die gerade gezeigte Karte kommt danach
      queue.unshift(u.it);
    } finally { busy = false; }
    toast('Bewertung zurückgenommen');
    show();
  }

  function finish() {
    current = null;
    progressEl.textContent = '';
    const next = items.filter(it => it.srs && it.srs.state !== 'new').map(it => it.srs.due).filter(d => d > Date.now()).sort((a, b) => a - b)[0];
    // Klausur-Prognose nach dieser Runde
    const after = groups.filter(g => g.ex).map(g => ({ g, p: planGroup(g) }));
    cardEl.replaceChildren(h('div', { class: 'empty' },
      h('div', { class: 'empty-ico' }, icon('learn')),
      h('h2', {}, total ? (exams.length ? 'Für heute geschafft!' : 'Geschafft!') : items.length ? 'Gerade nichts fällig' : 'Noch nichts zum Lernen'),
      h('p', { class: 'muted' }, total
        ? `${done} wiederholt${again ? `, ${again}× „Nochmal“` : ''}.`
        : items.length ? 'Alles hier ist auf dem neuesten Stand.' : 'Leg Karteikarten mit dem Rahmen-Werkzeug in einer Notiz an oder lass Claude ein Quiz erstellen.'),
      ...after.map(({ g, p }) => h('p', { class: 'small' }, `${g.ex.folder.name}: Klausur ${fmtDaysLeft(g.ex)} · am Klausurtag sitzen voraussichtlich ${Math.round(p.forecast * 100)} %` + (p.unseen ? ` · ${p.unseen} noch nie gelernt` : ''))),
      !exams.length && next ? h('p', { class: 'muted small' }, `Nächste Karte fällig in ${fmtInterval(next - Date.now())}.`) : null));
    footEl.replaceChildren(h('button', { class: 'btn primary', onclick: back }, 'Zurück'));
  }

  function onKey(e) {
    if (e.target.matches?.('input, textarea') || document.querySelector('.modal-back')) return; // Dialog offen (z. B. Löschen)
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); undoGrade(); }
    else if (current?.kind === 'q') return; // Quizfrage: Knöpfe der Frage
    else if (!revealed && (e.key === ' ' || e.key === 'Enter')) { e.preventDefault(); reveal(); }
    else if (revealed && /^[1-4]$/.test(e.key)) footEl.querySelectorAll('.rv-grade')[+e.key - 1]?.click();
  }
  addEventListener('keydown', onKey);
  // Tippen auf die Karte deckt auf – nicht Klicks in einer Quizfrage („Weiter“ zeigt sonst gleich die Antwort der nächsten Karte)
  cardEl.addEventListener('click', e => { if (!revealed && current?.card && !e.target.closest('.qz-card, button, input, textarea')) reveal(); });

  if (!total && items.length) toast('Gerade ist nichts fällig.');
  show();
  return async () => {
    alive = false;
    removeEventListener('keydown', onKey);
    for (const t of quizSave.values()) clearTimeout(t);
    const pending = [...new Set(items.filter(it => it.quiz && quizSave.has(it.quiz.id)).map(it => it.quiz))];
    for (const q of pending) await store.put('notebooks', q).catch(() => {});
    for (const id of [...prep.keys()]) discard(id);
  };
}
