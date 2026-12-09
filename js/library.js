// Bibliothek: Ordner (beliebig verschachtelt), Notizbücher, Import (OneNote, PDF), Backup.
import { store, uid, newNotebook, newPage, exportBackup, importBackup } from './store.js';
import { h, icon, menu, modal, confirmDialog, promptText, toast, progress, pickFiles, download, seg, field, safeName } from './ui.js';
import { importPdf, exportPdf, attachPdfText } from './pdfio.js';
import { loadIndex, importPage, hid } from './onenote.js';
import { syncDialog, syncEvents, syncStatus, syncProblem, setCardsOnly } from './sync.js';
import { hasCover, cachedCover, loadCover, pauseCovers, adoptThumbs, coverEvents } from './covers.js';
import { cloudConfigured, currentUser } from './cloud.js';

// Die gerade sichtbare Bibliothek aktualisieren, wenn der Sync etwas geholt hat bzw. sich sein Status ändert
let active = null;
syncEvents.addEventListener('received', () => active?.reload());
syncEvents.addEventListener('status', () => active?.status()); // nur den Sync-Knopf, nicht die ganze Bibliothek
import { TEMPLATES, PAPER_NAMES, drawBackground } from './ink.js';
import { isCard, createCard, deleteCard, isCardFolder, cardFolderFor, tidyCards, isTrashed, trashCard, restoreCard, purgeTrash, TRASH_DAYS } from './cards.js';
import { fmtInterval, newSrs } from './srs.js';
import { startOcclusion } from './occlusion.js';
import { loadImage } from './pdfio.js';
import { versionLabel } from './version.js';
import { splitDialog } from './split.js';
import { claudeDialog } from './claude.js';
import { checkInbox, inboxDialog } from './inbox.js';
import { storageDialog, shrinkWithProgress } from './storage.js';
import { mergeDialog } from './merge.js';
import { contentResults, keywordDialog, offlineCheck, takeLibSearch, LIBQ_KEY, FIND_KEY } from './findui.js';
import { isQuiz } from './quiz.js';
import { collect, planGroup, outlook, examOf, goalOf, goalCount, fmtGoal, pace, fmtExamDate, fmtDaysLeft, dayStart } from './exam.js';
import { aiSettingsDialog } from './ai.js';

const COVERS = ['#2f6fed', '#e0533d', '#2e9e6b', '#8a55d6', '#f0a020', '#3b4252', '#d94d8a', '#1a9bb0'];
const FOLDER_KEY = 'notizen.folder';
const RECENT_KEY = 'notizen.recent'; // zuletzt geöffnete Notizen (setzt der Editor)
const scrollPos = new Map();         // Ordner → Scrollposition, damit man nach einer Notiz wieder dort landet
// Suche: Groß-/Kleinschreibung und Akzente egal
const norm = s => (s || '').toLocaleLowerCase('de').normalize('NFD').replace(/[̀-ͯ]/g, '');

const fmtDate = ts => new Date(ts || Date.now()).toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' });
const clean = s => (s || '').replace(/\s+/g, ' ').trim();
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

export async function showLibrary(root) {
  let folders = [], notebooks = [];
  let current = null; // geöffneter Ordner (id) oder null = oberste Ebene
  try { current = localStorage.getItem(FOLDER_KEY) || null; } catch { /* egal */ }
  // Kopf (Titel, Knöpfe, Pfad), Suchfeld und Inhalt sind getrennt: Beim Tippen wird nur der Inhalt neu aufgebaut –
  // das Suchfeld bleibt stehen und behält die Tastatur.
  let query = '';
  const headEl = h('div', { class: 'lib-top' });
  const searchInput = h('input', { class: 'input', type: 'search', placeholder: 'Notizen und Ordner suchen', 'aria-label': 'Suchen', enterkeyhint: 'search', autocomplete: 'off',
    oninput: e => { query = e.target.value; searchEl.classList.toggle('has', !!query); renderBody(); wrap.scrollTop = 0; } });
  const searchEl = h('div', { class: 'lib-search' }, icon('search'), searchInput,
    h('button', { class: 'ibtn sm', type: 'button', title: 'Suche leeren', 'aria-label': 'Suche leeren', onclick: () => { clearSearch(); renderBody(); searchInput.focus(); } }, icon('close')));
  const bodyEl = h('div', { class: 'lib-body' });
  const wrap = h('div', { class: 'lib' }, headEl, searchEl, bodyEl);
  root.replaceChildren(wrap);
  function clearSearch() { query = ''; searchInput.value = ''; searchEl.classList.remove('has'); }
  function setSearch(q) { query = q; searchInput.value = q; searchEl.classList.toggle('has', !!q); renderBody(); wrap.scrollTop = 0; }
  // zurück aus einem Suchtreffer: dieselbe Suche wieder zeigen, an derselben Stelle
  let restore = takeLibSearch();
  if (restore && (restore.folder || null) === current && restore.q) { query = restore.q; searchInput.value = query; searchEl.classList.add('has'); }
  else restore = null;

  // ---------- Ordnerbaum ----------
  // Nachschlage-Tabellen statt bei jeder Frage alle Ordner/Notizen durchzugehen (index() läuft vor jedem Aufbau)
  let fmap = new Map(), kids = new Map(), notesBy = new Map(), cardsBy = new Map(), quizBy = new Map();
  function index() {
    fmap = new Map(folders.map(f => [f.id, f]));
    kids = new Map(); notesBy = new Map(); cardsBy = new Map(); quizBy = new Map();
    const add = (m, k, v) => { const l = m.get(k); if (l) l.push(v); else m.set(k, [v]); };
    for (const f of folders) add(kids, parentOf(f), f);
    for (const nb of notebooks) add(isCard(nb) ? cardsBy : isQuiz(nb) ? quizBy : notesBy, folderOf(nb), nb);
  }
  const byId = id => fmap.get(id);
  const parentOf = f => (f.parentId && fmap.has(f.parentId) ? f.parentId : null);
  const subfolders = id => [...(kids.get(id) || [])];
  const folderOf = n => (n.folderId && fmap.has(n.folderId) ? n.folderId : null);
  const notesIn = id => [...(notesBy.get(id) || [])];
  const cardsIn = id => [...(cardsBy.get(id) || [])];
  // Karteikarten im ganzen Teilbaum (null = alle) und wie viele davon jetzt dran sind (fällig + neu)
  const cardsUnder = id => (id ? descendants(id).flatMap(cardsIn) : notebooks.filter(isCard));
  // Lernbares (Karteikarten und Quizfragen) im Teilbaum, je Fach mit Klausurtermin ein eigener Tagesplan (exam.js).
  // Fächer nach ihrer Klausur sind pausiert und fehlen hier.
  const learnState = id => {
    const groups = collect(folders, notebooks, id ? new Set(descendants(id)) : null);
    const plans = groups.map(g => planGroup(g));
    return { groups, plans, items: groups.flatMap(g => g.items), today: plans.reduce((s, p) => s + p.total, 0) };
  };
  const pathTo = id => {
    const p = [];
    for (let f = byId(id); f && p.length < 50; f = byId(parentOf(f))) p.unshift(f);
    return p;
  };
  const descendants = id => { // Ordner-ids inkl. id selbst
    const out = [id];
    for (let i = 0; i < out.length; i++) for (const f of subfolders(out[i]).sort(byName)) out.push(f.id);
    return out;
  };
  const byDate = (a, b) => (b.updatedAt || 0) - (a.updatedAt || 0);
  // alphabetisch, Zahlen natürlich („2_…“ vor „10_…“), Groß-/Kleinschreibung und Akzente egal
  const ABC = new Intl.Collator('de', { numeric: true, sensitivity: 'base' });
  const byName = (a, b) => ABC.compare(a.name || '', b.name || '');
  const byTitle = (a, b) => ABC.compare(a.title || '', b.title || '') || byDate(a, b);

  // back: zu einem übergeordneten Ordner zurück → dort weitermachen, wo man war; sonst oben anfangen
  function go(id, back = false) {
    scrollPos.set(current || '', wrap.scrollTop);
    current = id || null;
    try { current ? localStorage.setItem(FOLDER_KEY, current) : localStorage.removeItem(FOLDER_KEY); } catch { /* egal */ }
    clearSearch();
    render();
    wrap.scrollTop = back ? scrollPos.get(current || '') || 0 : 0;
  }
  // Papierkorb: gelöschte Karten (trashedAt) gehören nicht in notebooks – sonst müsste jede Liste sie ausfiltern
  let trash = [];
  const loadNotebooks = async () => {
    let all = await store.getAll('notebooks');
    if (await purgeTrash(all)) all = await store.getAll('notebooks');
    trash = all.filter(isTrashed);
    return all.filter(n => !isTrashed(n));
  };
  async function reload() {
    [folders, notebooks] = await Promise.all([store.getAll('folders'), loadNotebooks()]);
    // Karteikarten gehören in den Karteikarten-Ordner des Fachs (auch ältere oder von Claude angelegte)
    if (await tidyCards(folders, notebooks)) folders = await store.getAll('folders');
    // alte Vorschaubilder aus den Datensätzen in den Gerätespeicher umziehen (covers.js)
    await adoptThumbs(notebooks).catch(err => console.warn('Vorschaubilder', err));
    index();
    if (current && !byId(current)) current = null;
    render();
  }

  // ---------- Vorschaubilder: erst laden, wenn die Karte in Sichtweite kommt ----------
  const coverNbs = new Map(); // Notiz-id → Notiz der gerade angezeigten Bilder
  let coverIO = null;
  function coverImg(nb) {
    const img = h('img', { alt: '', decoding: 'async', draggable: 'false', 'data-cover': nb.id });
    const url = cachedCover(nb); // schon in dieser Sitzung geladen: gleich zeigen, damit beim Neuaufbau nichts flackert
    if (url) img.src = url;
    coverNbs.set(nb.id, nb);
    return img;
  }
  function watchCovers() {
    coverIO?.disconnect();
    coverIO = new IntersectionObserver(entries => {
      for (const en of entries) {
        if (!en.isIntersecting) continue;
        coverIO.unobserve(en.target);
        const img = en.target, nb = coverNbs.get(img.dataset.cover);
        if (nb) loadCover(nb).then(url => { if (url && img.isConnected && img.getAttribute('src') !== url) img.src = url; }).catch(() => {});
      }
    }, { root: wrap, rootMargin: '400px 0px' });
    for (const img of bodyEl.querySelectorAll('img[data-cover]')) coverIO.observe(img);
  }
  const onCover = e => { // neu gezeichnetes Bild (z. B. nach dem Schließen einer Notiz) austauschen
    for (const img of bodyEl.querySelectorAll('img[data-cover]')) if (img.dataset.cover === e.detail.id) img.src = e.detail.url;
  };
  coverEvents.addEventListener('cover', onCover);

  // Hinweis, wenn der Cloud-Abgleich gerade nicht läuft (abgemeldet, wiederholter Fehler)
  const bannerEl = h('div', { class: 'lib-banner-host' });
  function drawBanner() {
    const pr = syncProblem();
    bannerEl.replaceChildren(...(pr ? [h('div', { class: 'lib-banner' + (pr.kind === 'error' ? ' err' : '') },
      h('span', { class: 'grow' }, pr.text),
      h('button', { class: 'btn sm', type: 'button', onclick: () => syncDialog(reload) }, pr.action))] : []));
  }

  function recentNotes() {
    let ids = [];
    try { ids = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]'); } catch { /* egal */ }
    const all = new Map(notebooks.map(nb => [nb.id, nb]));
    return ids.map(id => all.get(id)).filter(nb => nb && !isCard(nb) && !isQuiz(nb)).slice(0, 6);
  }
  const folderPath = id => pathTo(id).map(f => f.name).join(' › ');

  function render() {
    index();
    const path = pathTo(current);
    const here = path[path.length - 1] || null;
    const cardsHere = isCardFolder(here); // im Karteikarten-Ordner eines Fachs
    const ls = learnState(current), due = ls.today;
    // in einem Ordner sucht das Feld auch im Text der Skripte (Ordner samt Unterordnern)
    searchInput.placeholder = here && !cardsHere ? `In „${here.name}“ suchen – auch im Skripttext` : 'Notizen und Ordner suchen';
    syncBtn = syncButton();
    drawBanner();
    headEl.replaceChildren(...[
      h('header', { class: 'lib-head' },
        here ? h('button', { class: 'ibtn', title: 'Zurück', 'aria-label': 'Zurück', onclick: () => go(parentOf(here), true) }, icon('back')) : null,
        h('h1', {}, here ? here.name : 'Notizen'),
        h('div', { class: 'head-actions' },
        ls.items.length ? h('button', { class: 'btn learn-btn' + (due ? ' due' : ''), title: here ? `Karteikarten und Quiz in „${here.name}“ lernen` : 'Alles lernen, was heute dran ist', onclick: () => { location.hash = 'lernen' + (current ? '/' + current : ''); } },
          icon('learn'), h('span', { class: 'hide-sm' }, 'Lernen'), due ? h('span', { class: 'badge' }, due) : null) : null,
        cardsHere ? null : h('button', { class: 'btn', onclick: e => importMenu(e.currentTarget) }, icon('upload'), h('span', { class: 'hide-sm' }, 'Importieren')),
        cardsHere ? null : h('button', { class: 'ibtn', title: 'Neuer Ordner', 'aria-label': 'Neuer Ordner', onclick: newFolder }, icon('folderPlus')),
        cardsHere ? h('button', { class: 'btn primary', onclick: e => newFlashcard(e) }, icon('cardPlus'), h('span', { class: 'hide-sm' }, 'Karteikarte'))
          : h('button', { class: 'ibtn', title: 'Neue Karteikarte', 'aria-label': 'Neue Karteikarte', onclick: e => newFlashcard(e) }, icon('cardPlus')),
        cardsHere ? null : h('button', { class: 'btn primary', onclick: newNotebookDialog }, icon('plus'), h('span', { class: 'hide-sm' }, 'Notiz')),
        syncBtn,
        h('button', { class: 'ibtn', title: 'Mehr', 'aria-label': 'Mehr', onclick: e => (here ? folderMenu(here, e.currentTarget) : libMenu(e.currentTarget)) }, icon('more')))),
      here ? h('nav', { class: 'crumbs', 'aria-label': 'Ordnerpfad' },
        h('button', { onclick: () => go(null, true) }, 'Notizen'),
        path.map((f, i) => [h('span', { class: 'sep' }, '›'), i === path.length - 1 ? h('span', { class: 'cur' }, f.name) : h('button', { onclick: () => go(f.id, true) }, f.name)])) : null,
      bannerEl].filter(Boolean)); // replaceChildren würde null als Text "null" einfügen
    renderBody();
  }

  // Inhalt unter dem Suchfeld: der geöffnete Ordner – oder, solange etwas im Suchfeld steht, die Treffer
  function renderBody() {
    coverNbs.clear();
    stopContent?.();
    stopContent = null;
    const parts = query.trim() ? searchParts() : folderParts();
    bodyEl.replaceChildren(...parts.filter(Boolean));
    watchCovers();
  }
  function folderParts() {
    const here = byId(current) || null, cardsHere = isCardFolder(here);
    // alles alphabetisch (der Karteikarten-Ordner eines Fachs vorne); Karteikarten haben keinen Namen: neueste zuerst
    const subs = subfolders(current).sort((a, b) => isCardFolder(b) - isCardFolder(a) || byName(a, b));
    const notes = notesIn(current).sort(byTitle);
    const quizzes = [...(quizBy.get(current) || [])].sort(byTitle);
    const flash = cardsIn(current).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    const ls = learnState(current);
    // oberste Ebene: schnell zurück zu dem, woran man zuletzt saß (lohnt sich, sobald es Ordner gibt)
    const recent = !current && subs.length ? recentNotes() : [];
    return [
      ls.items.length && !cardsHere ? learnPanel(ls) : null,
      recent.length ? h('section', {}, h('h3', { class: 'sec-title' }, 'Zuletzt geöffnet'),
        h('div', { class: 'grid recent' }, recent.map(nb => card(nb, folderOf(nb) ? byId(folderOf(nb)).name : '')))) : null,
      subs.length ? h('section', {}, h('h3', { class: 'sec-title' }, 'Ordner'), h('div', { class: 'fgrid' }, subs.map(folderCard))) : null,
      quizzes.length ? h('section', {}, h('h3', { class: 'sec-title' }, `Quiz & Probeklausuren · ${quizzes.length}`), h('div', { class: 'fgrid' }, quizzes.map(quizCard))) : null,
      flash.length ? h('section', {}, h('h3', { class: 'sec-title' }, `Karteikarten · ${flash.length}`), h('div', { class: 'cgrid' }, flash.map(flashCard))) : null,
      notes.length ? h('section', {}, subs.length || flash.length || recent.length ? h('h3', { class: 'sec-title' }, 'Notizen') : null, h('div', { class: 'grid' }, notes.map(nb => card(nb)))) : null,
      !subs.length && !notes.length && !flash.length && !quizzes.length ? empty(here) : null];
  }
  // Suche: auf der obersten Ebene über alle Ordner, jedes Wort muss im Titel (Notiz) bzw. Namen (Ordner) vorkommen.
  // In einem Ordner nur dort (samt Unterordnern) – und zuerst im Text der Skripte (find.js).
  let stopContent = null, contentT = 0;
  const scopeNotesOf = fid => {
    const order = descendants(fid).filter(id => !isCardFolder(byId(id))), ids = new Set(order);
    return notebooks.filter(nb => !isCard(nb) && !isQuiz(nb) && ids.has(folderOf(nb)))
      .sort((a, b) => order.indexOf(folderOf(a)) - order.indexOf(folderOf(b)) || byTitle(a, b));
  };
  const scopeNotes = () => scopeNotesOf(current);
  function openHit(nb, pageId) {
    try {
      sessionStorage.setItem(LIBQ_KEY, JSON.stringify({ folder: current, q: query, scroll: wrap.scrollTop }));
      sessionStorage.setItem(FIND_KEY, JSON.stringify({ nb: nb.id, page: pageId, q: query }));
    } catch { /* egal */ }
    location.hash = 'nb/' + nb.id;
  }
  async function showKeywords() {
    const here = byId(current);
    const term = await keywordDialog(scopeNotes(), here?.name);
    if (term) setSearch(term);
  }
  function searchParts() {
    const words = norm(query).split(/\s+/).filter(Boolean);
    const hit = t => { const x = norm(t); return words.every(w => x.includes(w)); };
    const inFolder = current && !isCardFolder(byId(current));
    const scope = inFolder ? new Set(descendants(current)) : null;
    const fs = folders.filter(f => !isCardFolder(f) && hit(f.name) && (!scope || (f.id !== current && scope.has(f.id)))).sort(byName);
    const ns = notebooks.filter(nb => !isCard(nb) && !isQuiz(nb) && hit(nb.title) && (!scope || scope.has(folderOf(nb)))).sort(byTitle);
    const MAX = 60;
    if (inFolder) {
      const host = h('div', { class: 'fr-host' });
      const q = query, nbs = scopeNotes();
      clearTimeout(contentT);
      // erst kurz nach dem letzten Tastendruck suchen
      contentT = setTimeout(() => {
        if (!host.isConnected || q !== query) return;
        stopContent = contentResults(host, { nbs, query: q, open: openHit, onKeywords: showKeywords,
          onDone: () => { if (restore) { wrap.scrollTop = restore.scroll || 0; restore = null; } } });
      }, restore ? 0 : 200);
      return [host,
        ns.length ? h('section', {}, h('h3', { class: 'sec-title' }, `Titel · ${ns.length}`),
          h('div', { class: 'grid' }, ns.slice(0, MAX).map(nb => card(nb, folderPath(folderOf(nb)))))) : null,
        fs.length ? h('section', {}, h('h3', { class: 'sec-title' }, `Ordner · ${fs.length}`), h('div', { class: 'fgrid' }, fs.slice(0, 24).map(folderCard))) : null];
    }
    if (!fs.length && !ns.length) {
      return [h('div', { class: 'empty' }, h('div', { class: 'empty-ico' }, icon('search')), h('h2', {}, 'Nichts gefunden'),
        h('p', { class: 'muted' }, `Keine Notiz und kein Ordner mit „${query.trim()}“ im Namen.`))];
    }
    return [
      fs.length ? h('section', {}, h('h3', { class: 'sec-title' }, `Ordner · ${fs.length}`), h('div', { class: 'fgrid' }, fs.slice(0, 24).map(folderCard))) : null,
      ns.length ? h('section', {}, h('h3', { class: 'sec-title' }, `Notizen · ${ns.length}`),
        h('div', { class: 'grid' }, ns.slice(0, MAX).map(nb => card(nb, folderPath(folderOf(nb)) || 'Oberste Ebene'))),
        ns.length > MAX ? h('p', { class: 'muted small' }, `Die ersten ${MAX} von ${ns.length} – tipp noch ein Wort dazu.`) : null) : null];
  }

  // ---------- Lern-Übersicht: was heute dran ist, je Fach, und die nächsten 7 Tage ----------
  // Alles aus dem Lernstand (srs) der Karten und Quizfragen berechnet – wird also zwischen den Geräten abgeglichen.
  // Fächer mit Klausurtermin: eigener Tagesplan, Prognose für den Klausurtag, Endspurt (exam.js).
  let allSubjects = false;
  function learnPanel({ groups, plans, items }) {
    const now = Date.now(), t = new Date();
    // Tagesgrenzen nach Kalender (nicht 24 h): bei der Zeitumstellung hat ein Tag 23 oder 25 Stunden
    const day = i => new Date(t.getFullYear(), t.getMonth(), t.getDate() + i).getTime();
    const start = day(0), isNew = c => !c.srs || c.srs.state === 'new';
    const reviews = plans.reduce((s, p) => s + p.reviews.length, 0), news = plans.reduce((s, p) => s + p.news.length, 0);
    const today = items.filter(c => (c.srs?.last || 0) >= start).length;
    // 7-Tage-Balken nur für Fächer ohne Klausurtermin – Fächer mit Termin haben ihre eigene Vorschau bis zur Klausur
    const open = groups.filter(g => !g.ex).flatMap(g => g.items);
    const days = Array.from({ length: 7 }, (_, i) => open.filter(c => !isNew(c) && c.srs.due < day(i + 1) && (i === 0 || c.srs.due >= day(i))).length);
    const max = Math.max(1, ...days);
    const wd = i => new Date(day(i)).toLocaleDateString('de-DE', { weekday: 'short' }).replace('.', '');
    const label = id => {
      if (!id) return 'Ohne Fach';
      const names = pathTo(id).map(f => f.name), skip = pathTo(current).length;
      return names.slice(Math.min(skip, names.length - 1)).join(' › ');
    };
    // Fächer mit Klausurtermin
    const exams = groups.map((g, k) => ({ g, p: plans[k] })).filter(x => x.g.ex).sort((a, b) => a.g.ex.at - b.g.ex.at);
    const examRow = ({ g, p }) => {
      const ex = g.ex, pct = Math.round((p.forecast || 0) * 100);
      // Probeklausur vorschlagen: eine Woche und zwei, drei Tage vorher, wenn es ein Quiz gibt und länger keine war
      const quizzes = [...new Set(g.items.filter(it => it.quiz).map(it => it.quiz))];
      const lastAttempt = Math.max(0, ...quizzes.flatMap(q => (q.attempts || []).filter(a => a.finished).map(a => a.at)));
      const suggest = quizzes.length && [2, 3, 7, 8].includes(ex.daysLeft) && now - lastAttempt > 3 * 864e5
        ? quizzes.find(q => q.exam) || quizzes[0] : null;
      return h('div', { class: 'lp-exam' + (ex.endspurt ? ' endspurt' : '') },
        h('button', { class: 'lp-exam-main', type: 'button', onclick: () => { location.hash = 'lernen/' + ex.folder.id; } },
          h('div', { class: 'lp-exam-top' },
            h('b', { class: 'grow' }, label(ex.folder.id)),
            ex.endspurt ? h('span', { class: 'lp-tag' }, 'Endspurt') : null,
            h('span', { class: 'muted small' }, `Klausur ${fmtDaysLeft(ex)} · ${fmtExamDate(ex.at)}`)),
          h('div', { class: 'lp-exam-line' },
            p.total ? h('span', { class: 'badge' }, p.total) : null,
            h('span', {}, p.total ? `heute: ${p.reviews.length} wiederholen${p.news.length ? ` + ${p.news.length} neu` : ''}` : p.capped ? 'Tagesziel erreicht' : 'für heute erledigt'),
            p.unseen ? h('span', { class: 'muted small' }, `· ${p.unseen} noch nie gelernt`) : null,
            ex.startIn > 0 ? h('span', { class: 'muted small' }, `· Neue ab ${fmtExamDate(ex.start)}`) : null,
            g.goal ? h('span', { class: 'muted small' }, `· Ziel ${fmtGoal(g.goal)}`) : null),
          p.capped ? h('div', { class: 'lp-warn small' }, `Nach Plan wären heute ${p.need} dran – dein Tagesziel lässt ${p.need - p.total} liegen.${ex.daysLeft <= 3 ? ' Kurz vor der Klausur holst du das kaum noch auf.' : ' Der Rest wird auf die nächsten Tage verteilt.'}`) : null,
          outlookBars(g),
          h('div', { class: 'lp-forecast', title: 'Wie viel davon du am Klausurtag voraussichtlich noch weißt, wenn du ab jetzt nichts mehr lernst' },
            h('span', { class: 'small' }, `Am Klausurtag sitzen jetzt ${pct} %`),
            h('div', { class: 'qz-bar' + (pct < 60 ? ' low' : '') }, h('i', { style: { width: pct + '%' } })))),
        suggest ? h('button', { class: 'linkbtn lp-suggest', type: 'button', onclick: () => { location.hash = 'quiz/' + suggest.id; } }, `Zeit für eine Probeklausur: „${suggest.title}“`) : null);
    };
    // ohne Termin: wie bisher je Fach (Ordner, in dem der Karteikarten-Ordner liegt)
    const bySubj = new Map();
    for (const { g, p } of groups.map((g, k) => ({ g, p: plans[k] })).filter(x => !x.g.ex)) {
      const inPlan = new Set([...p.reviews, ...p.news]);
      for (const c of g.items) {
        const fid = c.card ? folderOf(c.card) : folderOf(c.quiz), kf = byId(fid), id = kf ? (isCardFolder(kf) ? parentOf(kf) : kf.id) : null;
        const e = bySubj.get(id) || { id, kf: kf?.id, due: 0, fresh: 0 };
        if (inPlan.has(c)) { if (isNew(c)) e.fresh++; else e.due++; }
        bySubj.set(id, e);
      }
    }
    const subjects = [...bySubj.values()].sort((a, b) => b.due + b.fresh - (a.due + a.fresh) || label(a.id).localeCompare(label(b.id), 'de'));
    const shown = allSubjects ? subjects : subjects.slice(0, 5);
    const stat = (n, l) => h('div', { class: 'lp-stat' }, h('b', {}, n), h('span', {}, l));
    const goalOfSubj = id => (id ? goalOf(folders, id) : null);
    return h('section', { class: 'learn-panel' },
      h('div', { class: 'lp-head' },
        h('div', { class: 'lp-stats' }, stat(reviews, 'fällig'), stat(news, 'neu heute'), stat(today, 'heute gelernt')),
        open.length ? h('div', { class: 'lp-days', title: exams.length ? 'Fächer ohne Klausurtermin: fällige Wiederholungen in den nächsten 7 Tagen' : 'Fällige Wiederholungen in den nächsten 7 Tagen' },
          days.map((n, i) => h('div', { class: 'lp-day' + (i === 0 ? ' now' : '') },
            h('b', {}, n || ''), h('div', { class: 'lp-bar' }, h('i', { style: { height: Math.round((n / max) * 100) + '%' } })), h('span', {}, i ? wd(i) : 'heute')))) : null),
      exams.length ? h('div', { class: 'lp-exams' }, exams.map(examRow)) : null,
      subjects.length && (subjects.length > 1 || current === null || exams.length) ? h('div', { class: 'lp-subjects' },
        shown.map(e => h('button', { class: 'lp-subj', type: 'button', onclick: () => { location.hash = 'lernen/' + (e.id || e.kf); } },
          h('span', { class: 'grow' }, label(e.id)),
          e.due ? h('span', { class: 'badge' }, e.due) : null,
          e.fresh ? h('span', { class: 'muted small' }, e.fresh + ' neu') : null,
          goalOfSubj(e.id) ? h('span', { class: 'muted small' }, 'Ziel ' + fmtGoal(goalOfSubj(e.id))) : null,
          !e.due && !e.fresh ? h('span', { class: 'muted small' }, 'erledigt') : null)),
        subjects.length > 5 ? h('button', { class: 'linkbtn', type: 'button', onclick: () => { allSubjects = !allSubjects; render(); } },
          allSubjects ? 'Weniger anzeigen' : `Alle ${subjects.length} Fächer`) : null) : null);
  }

  // Vorschau bis zur Klausur: je Tag, wie viel voraussichtlich dran ist (Lernen, Puffer, Endspurt, Klausur)
  function outlookBars(g) {
    const days = outlook(g.items, g.ex, Date.now(), g.goal);
    if (days.length < 2) return null;
    const max = Math.max(1, ...days.map(d => d.n));
    const wd = at => new Date(at).toLocaleDateString('de-DE', { weekday: 'short' }).replace('.', '');
    const tip = { learn: 'Lernen: Wiederholungen und Neue', buffer: 'Puffer: nur noch Wiederholungen', end: 'Endspurt: alles Wackelige', exam: 'Klausur' };
    return h('div', { class: 'lp-outlook' },
      h('div', { class: 'lp-days' }, days.map((d, i) => h('div', { class: `lp-day ph-${d.phase}${i === 0 ? ' now' : ''}${d.over ? ' over' : ''}`, title: tip[d.phase] + (d.phase === 'exam' ? '' : ` · etwa ${d.n}${d.over ? ' (Tagesziel)' : ''}`) },
        h('b', {}, d.phase === 'exam' ? '' : d.n || ''),
        h('div', { class: 'lp-bar' }, h('i', { style: { height: d.phase === 'exam' ? '100%' : Math.round((d.n / max) * 100) + '%' } })),
        h('span', {}, i === 0 ? 'heute' : wd(d.at))))),
      h('div', { class: 'lp-legend small muted' },
        h('span', { class: 'ph-learn' }, 'Lernen'), h('span', { class: 'ph-buffer' }, 'Puffer'), h('span', { class: 'ph-end' }, 'Endspurt'), h('span', { class: 'ph-exam' }, 'Klausur'),
        days.length <= g.ex.daysLeft ? h('span', {}, `(die ersten ${days.length} von ${g.ex.daysLeft + 1} Tagen)`) : null));
  }

  // Lernplan eines Fachs: Klausurtermin (folder.exam – danach pausiert) und Tagesziel (folder.goal)
  async function examDialog(f) {
    const ex = examOf(folders, f.id);
    const own = !!f.exam?.date;
    const todayIso = new Date(dayStart() - new Date().getTimezoneOffset() * 6e4).toISOString().slice(0, 10);
    const input = h('input', { class: 'input', type: 'date', value: f.exam?.date || '', min: todayIso });
    const startIn = h('input', { class: 'input', type: 'date', value: f.exam?.start || '' });
    const inherited = !f.goal && goalOf(folders, f.id);
    let mode = f.goal?.n ? 'n' : f.goal?.min ? 'min' : 'auto';
    const num = h('input', { class: 'input goal-num', type: 'number', min: 1, max: 999, inputmode: 'numeric' });
    const hint = h('p', { class: 'muted small goal-hint' });
    const box = h('div', { class: 'goal-box' });
    const need = learnState(f.id).plans.reduce((s, p) => s + p.need, 0);
    const upd = () => {
      const v = Math.max(0, Math.round(+num.value || 0));
      num.hidden = mode === 'auto';
      const plan = need ? ` Nach Plan wären es heute ${need}.` : '';
      hint.textContent = mode === 'auto'
        ? `Die App fragt so viel, wie der Plan braucht.${plan}`
        : mode === 'n'
          ? `Höchstens ${v || '…'} Karten und Fragen pro Tag – Wiederholungen zuerst, die wackeligsten vorne, dann Neue.${plan}`
          : `Etwa ${v || '…'} Minuten pro Tag. Bei deinem Tempo (gemessen: ${Math.round(pace())} s pro Frage) sind das rund ${v ? goalCount({ min: v }) : '…'} Karten und Fragen.${plan}`;
    };
    const draw = () => {
      if (mode === 'n' && !(+num.value)) num.value = 40;
      if (mode === 'min' && !(+num.value)) num.value = 15;
      box.replaceChildren(seg([['auto', 'Nach Plan'], ['n', 'Anzahl'], ['min', 'Minuten']], mode, v => { mode = v; num.value = (v === 'n' ? f.goal?.n : v === 'min' ? f.goal?.min : '') || ''; draw(); }), num);
      upd();
    };
    num.value = f.goal?.n || f.goal?.min || '';
    num.addEventListener('input', upd);
    draw();
    const res = await modal({
      title: `Lernplan: ${f.name}`,
      body: h('div', { class: 'help' },
        h('p', {}, 'Mit Klausurtermin plant die App rückwärts vom Termin: jeden Tag die fälligen Wiederholungen und ein fester Anteil neuer Karten und Quizfragen, sodass drei Tage vorher alles mindestens einmal dran war. Die letzten zwei Tage sind Endspurt, nach der Klausur ist das Fach pausiert.'),
        !own && ex ? h('p', { class: 'muted small' }, `Termin gilt hier schon über „${ex.folder.name}“ (${fmtExamDate(ex.at)}).`) : null,
        field('Datum der Klausur', input),
        field('Lernbeginn (optional – vorher nur Wiederholungen, keine neuen Karten)', startIn),
        field('Pro Tag üben', box), hint,
        inherited ? h('p', { class: 'muted small' }, `Ohne eigenes Ziel gilt das des übergeordneten Ordners (${fmtGoal(inherited)}).`) : null),
      actions: [
        own && { label: 'Termin entfernen', value: 'del' },
        { label: 'Abbrechen', value: null },
        { label: 'Speichern', value: 'save', primary: true },
      ].filter(Boolean),
    });
    if (res === 'save') {
      if (input.value) f.exam = { date: input.value, ...(startIn.value && startIn.value < input.value ? { start: startIn.value } : {}) }; else delete f.exam;
      const v = Math.max(1, Math.min(999, Math.round(+num.value || 0)));
      if (mode === 'n' && +num.value) f.goal = { n: v };
      else if (mode === 'min' && +num.value) f.goal = { min: v };
      else delete f.goal;
    } else if (res === 'del') delete f.exam;
    else return;
    await store.put('folders', f);
    render();
    const ex2 = f.exam ? examOf(folders, f.id) : null;
    toast([ex2 ? `Klausur am ${fmtExamDate(ex2.at)}` : res === 'del' ? 'Termin entfernt' : '', f.goal ? `Tagesziel ${fmtGoal(f.goal)}` : ''].filter(Boolean).join(' · ') || 'Lernplan gespeichert');
  }

  let syncBtn = null;
  function updateSyncButton() {
    drawBanner();
    if (!syncBtn?.isConnected) return;
    const b = syncButton();
    syncBtn.replaceWith(b);
    syncBtn = b;
  }
  function syncButton() {
    const st = syncStatus(), cloud = cloudConfigured(), user = cloud && currentUser();
    const title = !cloud ? 'Synchronisieren (über den PC)' : !user ? 'Cloud-Sync: nicht angemeldet'
      : { busy: 'Wird abgeglichen …', error: 'Sync-Fehler: ' + st.text, offline: 'Offline – wird abgeglichen, sobald du online bist', ok: 'Abgeglichen' }[st.state] || 'Synchronisieren';
    return h('button', { class: `ibtn sync-btn ${st.state}${cloud && !user ? ' off' : ''}`, title, 'aria-label': title, onclick: () => syncDialog(reload) }, icon('sync'));
  }

  function folderCard(f) {
    const nSub = subfolders(f.id).length, nNotes = notesIn(f.id).length, under = cardsUnder(f.id);
    const due = learnState(f.id).today; // wie im Tagesplan (vor einer Klausur: Wiederholungen + die Neuen für heute)
    const ex = f.exam?.date ? examOf(folders, f.id) : null;
    const info = [ex ? (ex.paused ? 'Klausur vorbei – pausiert' : `Klausur ${fmtDaysLeft(ex)}`) : '', nSub ? plural(nSub, 'Ordner', 'Ordner') : '', nNotes ? plural(nNotes, 'Notiz', 'Notizen') : '',
      under.length ? plural(under.length, 'Karte', 'Karten') + (due ? ` (${due} dran)` : '') : ''].filter(Boolean).join(' · ') || 'leer';
    const cards = isCardFolder(f);
    return h('div', { class: 'fcard' + (cards ? ' cards' : ''), oncontextmenu: e => { e.preventDefault(); folderMenu(f, e.currentTarget); } },
      h('button', { class: 'fopen', onclick: () => go(f.id) },
        h('span', { class: 'fico', style: { '--c': cards ? '#f0a020' : f.color || '#2f6fed' } }, icon(cards ? 'card' : 'folder')),
        h('span', { class: 'ftext' }, h('b', {}, f.name), h('span', { class: 'muted small' }, info))),
      h('button', { class: 'ibtn sm', title: 'Optionen', 'aria-label': 'Ordneroptionen', onclick: e => folderMenu(f, e.currentTarget) }, icon('more')));
  }

  // where: statt Seitenzahl/Datum zeigen, wo die Notiz liegt (Suche, „Zuletzt geöffnet“)
  function card(nb, where = null) {
    const open = () => { location.hash = 'nb/' + nb.id; };
    const cover = hasCover(nb)
      ? h('div', { class: 'cover doc' }, coverImg(nb))
      : h('div', { class: 'cover', style: { '--c': nb.color } }, h('div', { class: 'label' }, nb.title));
    const n = nb.pageIds.length;
    return h('div', { class: 'nb-card', oncontextmenu: e => { e.preventDefault(); nbMenu(nb, e.currentTarget); } },
      h('button', { class: 'cover-btn', 'aria-label': nb.title + ' öffnen', onclick: open }, cover),
      h('div', { class: 'nb-meta' },
        h('div', { class: 'grow', onclick: open },
          h('div', { class: 't' }, nb.title),
          h('div', { class: 's' }, where != null ? where || fmtDate(nb.updatedAt) : n > 1 ? `${n} Seiten · ${fmtDate(nb.updatedAt)}` : fmtDate(nb.updatedAt))),
        h('button', { class: 'ibtn sm', title: 'Optionen', 'aria-label': 'Optionen', onclick: e => nbMenu(nb, e.currentTarget) }, icon('more'))));
  }

  // ---------- Quiz (quiz.js) ----------
  function quizCard(q) {
    const now = Date.now(), qs = q.questions || [];
    const due = qs.filter(x => !x.srs || x.srs.state === 'new' || x.srs.due <= now).length;
    const last = (q.attempts || []).filter(a => a.finished).slice(-1)[0];
    const info = [`${qs.length} Fragen`, q.timeLimit ? `${q.timeLimit} Min` : '', last ? `zuletzt Note ${last.grade}` : due ? `${due} zu üben` : 'alles gelernt'].filter(Boolean).join(' · ');
    return h('div', { class: 'fcard quiz', oncontextmenu: e => { e.preventDefault(); quizMenu(q, e.currentTarget); } },
      h('button', { class: 'fopen', onclick: () => { location.hash = 'quiz/' + q.id; } },
        h('span', { class: 'fico', style: { '--c': '#8a55d6' } }, icon(q.exam ? 'file' : 'learn')),
        h('span', { class: 'ftext' }, h('b', {}, q.title), h('span', { class: 'muted small' }, info))),
      h('button', { class: 'ibtn sm', title: 'Optionen', 'aria-label': 'Quizoptionen', onclick: e => quizMenu(q, e.currentTarget) }, icon('more')));
  }
  function quizMenu(q, anchor) {
    menu(anchor, [
      { icon: 'edit', label: 'Umbenennen', onClick: async () => {
        const t = await promptText('Quiz umbenennen', q.title);
        if (t) { q.title = t; await store.put('notebooks', q); render(); }
      } },
      { icon: 'folder', label: 'In Ordner verschieben', onClick: () => moveDialog(q) },
      { icon: 'undo', label: 'Lernstand zurücksetzen', onClick: async () => {
        for (const x of q.questions || []) delete x.srs;
        await store.put('notebooks', q); render(); toast('Alle Fragen gelten wieder als neu');
      } },
      { sep: true },
      { icon: 'trash', label: 'Löschen', danger: true, onClick: async () => {
        if (!(await confirmDialog('Quiz löschen?', `„${q.title}“ mit allen Fragen und Ergebnissen wird gelöscht.`, 'Löschen', true))) return;
        await store.del('notebooks', q.id);
        await reload();
      } },
    ]);
  }
  // Auftrag für Claude zum Kopieren: Claude liest die Skripte (read_script) und legt das Quiz an (create_quiz)
  async function quizPrompt(f) {
    let kind = 'exam', count = 20;
    const scripts = scopeNotesOf(f.id).map(nb => `„${nb.title}“`).join(', ');
    const text = h('textarea', { class: 'input', rows: 8, readonly: true });
    const draw = () => {
      text.value = kind === 'exam'
        ? `Erstelle mit dem Notizen-Connector eine Probeklausur für „${f.name}“ (Ordner-id ${f.id}): Lies die Skripte im Ordner mit read_script (${scripts || 'alle Notizen dort'}). Gemischte Aufgaben wie in einer echten Klausur – vor allem Freitext („Nennen Sie…“, „Erklären Sie…“, „Begründen Sie…“) mit Musterlösung und Punkten, dazu einige Auswahl- und Richtig/Falsch-Fragen. Etwa 50 Punkte, Zeitlimit 60 Minuten, jede Aufgabe mit Thema und Quelle (Skript und Seite). Lege sie mit create_quiz an (exam: true).`
        : `Erstelle mit dem Notizen-Connector ein Lern-Quiz mit ${count} Fragen für „${f.name}“ (Ordner-id ${f.id}): Lies die Skripte im Ordner mit read_script (${scripts || 'alle Notizen dort'}). Gemischte Fragetypen (Auswahl, Mehrfachauswahl, Richtig/Falsch, Lückentext, kurze Freitext-Fragen), die wichtigsten Inhalte aller Skripte abdecken, jede Frage mit Thema, kurzer Erklärung und Quelle (Skript und Seite). Lege es mit create_quiz an.`;
    };
    draw();
    const copy = async () => {
      try { await navigator.clipboard.writeText(text.value); toast('Auftrag kopiert – jetzt im Claude-Chat einfügen'); }
      catch { text.focus(); text.select(); toast('Markiert – jetzt kopieren'); }
    };
    await modal({
      title: 'Quiz mit Claude erstellen',
      body: h('div', { class: 'help' },
        h('p', {}, 'Claude erstellt die Fragen im Chat aus deinen Skripten – mit deinem Claude-Abo, ohne Zusatzkosten. Der Connector „Notizen“ muss im Chat eingeschaltet sein. Das Quiz erscheint danach hier im Ordner.'),
        field('Art', seg([['exam', 'Probeklausur'], ['quiz', 'Lern-Quiz']], kind, v => { kind = v; draw(); })),
        field('Auftrag für Claude (kannst du im Chat noch anpassen)', text),
        h('div', { class: 'row' }, h('button', { class: 'btn primary', type: 'button', onclick: copy }, icon('copy'), 'Kopieren'),
          h('a', { class: 'btn', href: 'https://claude.ai/new', target: '_blank', rel: 'noopener' }, 'Claude öffnen')),
        h('p', { class: 'muted small' }, 'Tipp: Skripte müssen durchsuchbar sein (Offline-Check), sonst sieht Claude den Folientext nicht. Die App lädt den Text dafür automatisch hoch, wenn du angemeldet bist.')),
      actions: [{ label: 'Schließen', value: null }],
    });
  }

  // ---------- Karteikarten ----------
  const openCard = nb => { location.hash = (nb.occl ? 'abdecken/' : 'nb/') + nb.id; };
  function flashCard(nb) {
    const open = () => openCard(nb);
    const s = nb.srs || newSrs(), now = Date.now();
    const state = nb.flag ? 'nicht verstanden' : nb.suspended ? 'pausiert' : s.state === 'new' ? 'neu' : s.due <= now ? 'dran' : 'in ' + fmtInterval(s.due - now);
    const tags = (nb.tags || []).length ? h('div', { class: 'fc-tags' }, ...nb.tags.slice(0, 4).map(t => h('span', { class: 'fc-tag' }, t)), nb.tags.length > 4 ? h('span', { class: 'fc-tag' }, '+' + (nb.tags.length - 4)) : null) : null;
    return h('div', { class: 'fc-card' + (nb.suspended ? ' suspended' : ''), oncontextmenu: e => { e.preventDefault(); flashMenu(nb, e.currentTarget); } },
      h('button', { class: 'fc-face', 'aria-label': 'Karteikarte öffnen', onclick: open }, coverImg(nb)),
      h('div', { class: 'nb-meta' },
        h('div', { class: 'grow s' + (nb.flag ? ' flag' : !nb.suspended && (s.state === 'new' || s.due <= now) ? ' due' : '') }, state),
        h('button', { class: 'ibtn sm', title: 'Optionen', 'aria-label': 'Kartenoptionen', onclick: e => flashMenu(nb, e.currentTarget) }, icon('more'))),
      tags);
  }
  function flashMenu(nb, anchor) {
    menu(anchor, [
      { icon: 'edit', label: nb.occl ? 'Bereiche bearbeiten' : 'Bearbeiten', onClick: () => openCard(nb) },
      nb.source?.noteId && { icon: 'book', label: 'Im Skript zeigen', onClick: () => { location.hash = 'nb/' + nb.source.noteId; } },
      { icon: 'folder', label: 'In Ordner verschieben', onClick: () => moveDialog(nb) },
      { icon: 'undo', label: 'Lernstand zurücksetzen', onClick: async () => { nb.srs = newSrs(); await store.put('notebooks', nb); render(); toast('Karte gilt wieder als neu'); } },
      nb.flag && { icon: 'help', label: 'Markierung „Nicht verstanden“ entfernen', onClick: async () => { delete nb.flag; await store.put('notebooks', nb); render(); } },
      nb.explain && { icon: 'sparkle', label: 'Erklärung von Claude …', onClick: () => modal({ title: 'Erklärung von Claude', body: h('div', { class: 'help' }, h('p', { class: 'rv-explain-text' }, nb.explain.text), nb.explain.note ? h('p', { class: 'muted small' }, `Deine Frage: „${nb.explain.note}“`) : null), actions: [{ label: 'Erklärung löschen', value: 'del' }, { label: 'Schließen', value: null, primary: true }] }).then(async v => { if (v === 'del') { delete nb.explain; await store.put('notebooks', nb); render(); } }) },
      { icon: nb.suspended ? 'play' : 'pause', label: nb.suspended ? 'Fortsetzen' : 'Pausieren (nicht abfragen)', onClick: async () => {
        if (nb.suspended) delete nb.suspended; else nb.suspended = Date.now();
        await store.put('notebooks', nb); render();
        toast(nb.suspended ? 'Pausiert – wird nicht mehr abgefragt' : 'Wird wieder abgefragt');
      } },
      { icon: 'tag', label: 'Tags …', onClick: async () => {
        const v = await promptText('Tags (mit Komma trennen)', (nb.tags || []).join(', '), 'z. B. Klausur, schwer');
        if (v == null) return;
        const seen = new Set(), tags = v.split(',').map(t => t.trim().replace(/\s+/g, ' ').slice(0, 40)).filter(t => t && !seen.has(t.toLowerCase()) && seen.add(t.toLowerCase()));
        if (tags.length) nb.tags = tags.slice(0, 20); else delete nb.tags;
        await store.put('notebooks', nb); render();
      } },
      { sep: true },
      { icon: 'trash', label: 'Löschen', danger: true, onClick: async () => {
        await trashCard(nb);
        await reload();
        toast(`Im Papierkorb – ${TRASH_DAYS} Tage lang wiederherstellbar (⋯ → Papierkorb)`);
      } },
    ]);
  }
  function newFlashcard(e) {
    menu(e.currentTarget, [
      { icon: 'cardPlus', label: 'Leere Karteikarte', onClick: async () => { const nb = await createCard({ folderId: current }); location.hash = 'nb/' + nb.id; } },
      { icon: 'card', label: 'Abdeck-Karte aus Bild oder Foto …', onClick: newOcclusionFromImage },
      { sep: true },
      { header: 'Tipp' },
      { label: 'Im Skript: Werkzeug „Karteikarte aus Bereich“', onClick: () => toast('Öffne eine Notiz und wähle das Rahmen-Werkzeug in der Werkzeugleiste.') },
    ]);
  }
  // Muss direkt im Klick laufen (Dateiauswahl am iPad)
  function newOcclusionFromImage() {
    pickFiles('image/*').then(async ([f]) => {
      if (!f) return;
      const pr = progress('Bild wird vorbereitet …');
      try {
        const bmp = await loadImage(f);
        const k = Math.min(1, 2400 / Math.max(bmp.width, bmp.height)); // große Fotos verkleinern
        const c = document.createElement('canvas');
        c.width = Math.round(bmp.width * k);
        c.height = Math.round(bmp.height * k);
        c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
        bmp.close?.();
        const blob = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.88));
        const key = 'img_' + uid();
        await store.putBlob(key, blob);
        startOcclusion({ key, w: 1000, h: Math.round((1000 * c.height) / c.width), folderId: current, returnTo: '' });
      } catch (err) {
        console.error(err);
        toast('Das Bild konnte nicht geladen werden.');
      } finally { pr.close(); }
    });
  }

  function empty(here) {
    if (isCardFolder(here)) {
      return h('div', { class: 'empty' },
        h('div', { class: 'empty-ico' }, icon('card')),
        h('h2', {}, 'Noch keine Karteikarten'),
        h('p', { class: 'muted' }, 'Öffne eine Notiz dieses Fachs und zieh mit dem Rahmen-Werkzeug einen Bereich auf – die Karte landet hier.'),
        h('div', { class: 'row' }, h('button', { class: 'btn primary', onclick: e => newFlashcard(e) }, icon('cardPlus'), 'Neue Karteikarte')));
    }
    return h('div', { class: 'empty' },
      h('div', { class: 'empty-ico' }, icon(here ? 'folder' : 'book')),
      h('h2', {}, here ? 'Dieser Ordner ist leer' : 'Noch keine Notizen'),
      h('p', { class: 'muted' }, here ? 'Leg hier eine Notiz oder einen Unterordner an.' : 'Leg eine neue Notiz an oder hol dir deine OneNote-Notizbücher vom PC.'),
      h('div', { class: 'row' },
        h('button', { class: 'btn primary', onclick: newNotebookDialog }, icon('plus'), 'Neue Notiz'),
        here ? h('button', { class: 'btn', onclick: newFolder }, icon('folderPlus'), 'Neuer Ordner')
          : h('button', { class: 'btn', onclick: pcImportDialog }, icon('book'), 'OneNote vom PC holen')));
  }

  // ---------- Notizen ----------
  async function newNotebookDialog() {
    let color = COVERS[notebooks.length % COVERS.length], template = 'lined', paper = 'white', size = 'a4p', typed = false;
    const title = h('input', { class: 'input', value: 'Neue Notiz', 'aria-label': 'Titel' });
    const preview = k => {
      const c = h('canvas', { width: 108, height: 152 });
      const ctx = c.getContext('2d');
      // Ausschnitt statt ganzer Seite, damit die Linien in der Vorschau sichtbar sind
      ctx.scale(108 / 360, 152 / 507);
      drawBackground(ctx, { w: 360, h: 507, template: k, paper });
      return c;
    };
    const tplBox = h('div');
    const drawTpl = () => tplBox.replaceChildren(seg(TEMPLATES, template, v => { template = v; }, preview));
    drawTpl();
    const ok = await modal({
      title: 'Neue Notiz',
      body: h('div', { class: 'form' },
        field('Titel', title),
        field('Art', seg([[false, 'Handschrift'], [true, 'Getippt (z. B. Cheatsheet)']], typed, v => {
          typed = v;
          if (v && title.value === 'Neue Notiz') title.value = 'Cheatsheet';
          if (v) { template = 'blank'; drawTpl(); }
        })),
        field('Cover', seg(COVERS.map(c => [c, '']), color, v => { color = v; }, c => h('i', { class: 'cdot', style: { background: c } }), 'covers')),
        field('Vorlage', tplBox),
        field('Papier', seg(PAPER_NAMES, paper, v => { paper = v; drawTpl(); })),
        field('Format', seg([['a4p', 'A4 Hochformat'], ['a4l', 'A4 Querformat']], size, v => { size = v; }))),
      actions: [{ label: 'Abbrechen', value: false }, { label: 'Erstellen', value: true, primary: true }],
      onOpen: () => { title.focus(); title.select(); },
    });
    if (!ok) return;
    const nb = newNotebook({ title: title.value.trim() || 'Unbenannt', color, template, paper, size, folderId: current });
    if (typed) nb.typed = true; // öffnet mit dem Textwerkzeug, Textfelder über die ganze Breite (editor.js)
    const p = newPage(nb);
    nb.pageIds = [p.id];
    await store.put('pages', p);
    await store.put('notebooks', nb);
    location.hash = 'nb/' + nb.id;
  }

  function nbMenu(nb, anchor) {
    menu(anchor, [
      { icon: 'edit', label: 'Umbenennen', onClick: async () => {
        const t = await promptText('Notiz umbenennen', nb.title);
        if (t) { nb.title = t; await store.put('notebooks', nb); render(); }
      } },
      !hasCover(nb) && { icon: 'palette', label: 'Cover-Farbe', onClick: () => coverDialog(nb) },
      { icon: 'folder', label: 'In Ordner verschieben', onClick: () => moveDialog(nb) },
      { icon: 'download', label: 'Als PDF exportieren', onClick: () => exportNb(nb) },
      { icon: 'file', label: 'In Seiten aufteilen', onClick: async () => { if (await splitDialog([nb])) await reload(); } },
      { icon: 'copy', label: 'Mit anderer Notiz zusammenführen …', onClick: async () => { if (await mergeDialog(nb, notebooks)) await reload(); } },
      { icon: 'search', label: 'Durchsuchbar machen (Original-PDF wählen) …', onClick: () => pdfTextFor(nb) },
      (nb.kind === 'pdf' || nb.kind === 'onenote') && { icon: 'download', label: 'Speicher verkleinern', onClick: async () => { await shrinkWithProgress([nb]); await reload(); } },
      { sep: true },
      { icon: 'trash', label: 'Löschen', danger: true, onClick: async () => {
        if (!(await confirmDialog('Notiz löschen?', `„${nb.title}“ wird mit allen Seiten endgültig gelöscht.`, 'Löschen', true))) return;
        await store.deleteNotebook(nb);
        await reload();
        toast('Notiz gelöscht');
      } },
    ]);
  }

  // Text aus dem Original-PDF übernehmen (ältere Importe haben nur Seitenbilder – siehe pdfio.attachPdfText)
  function pdfTextFor(nb) {
    pickFiles('application/pdf,.pdf').then(async ([f]) => {
      if (!f) return;
      const pr = progress('Text wird übernommen …');
      try {
        const r = await attachPdfText(nb, f, (i, n) => pr.set(`Seite ${i} von ${n}`, i / n));
        pr.close();
        await modal({
          title: !r.slides ? 'Keine Folien in dieser Notiz' : r.withText ? 'Notiz ist jetzt durchsuchbar' : 'Kein Text im PDF',
          body: h('div', {},
            h('p', {}, !r.slides ? 'Diese Notiz hat keine Folien ohne Text (keine Seitenbilder, keine Folienbilder) – da gibt es nichts zu übernehmen.'
              : r.withText ? `Text von ${r.withText} Folien übernommen. Deine Handschrift bleibt, wie sie ist.`
                : 'Dieses PDF enthält keinen Text – vermutlich eingescannte Seiten. Durchsuchbar wird es so leider nicht.'),
            r.slides && r.slides !== r.pdfPages ? h('p', { class: 'muted small' }, `Achtung: Die Notiz hat ${r.slides} Folien, das PDF ${r.pdfPages} Seiten. Zugeordnet wurde der Reihe nach – stimmt das PDF? Am besten eine Suche ausprobieren und prüfen, ob die markierte Stelle passt.`) : null),
        });
      } catch (err) {
        console.error(err);
        toast('Das hat nicht geklappt: ' + err.message);
      } finally { pr.close(); }
    });
  }

  async function coverDialog(nb) {
    let color = nb.color;
    const ok = await modal({
      title: 'Cover-Farbe',
      body: seg(COVERS.map(c => [c, '']), color, v => { color = v; }, c => h('i', { class: 'cdot', style: { background: c } }), 'covers'),
      actions: [{ label: 'Abbrechen', value: false }, { label: 'Übernehmen', value: true, primary: true }],
    });
    if (!ok) return;
    nb.color = color;
    await store.put('notebooks', nb);
    render();
  }

  // Zielordner aus dem ganzen Baum wählen; exclude: Ordner (samt Unterordnern), die nicht wählbar sind
  async function pickFolder(title, selected, exclude = []) {
    const tree = [[null, 'Oberste Ebene', 0]];
    const walk = (id, depth) => {
      for (const f of subfolders(id).sort(byName)) {
        if (exclude.includes(f.id) || isCardFolder(f)) continue; // Karten wandern automatisch in den Karteikarten-Ordner
        tree.push([f.id, f.name, depth]);
        walk(f.id, depth + 1);
      }
    };
    walk(null, 1);
    let target = selected;
    const list = h('div', { class: 'tree' });
    const draw = () => list.replaceChildren(...tree.map(([id, name, d]) =>
      h('button', { type: 'button', class: 'tree-item' + (id === target ? ' on' : ''), style: { paddingLeft: 12 + d * 18 + 'px' }, onclick: () => { target = id; draw(); } },
        icon(id ? 'folder' : 'book'), name)));
    draw();
    const ok = await modal({ title, body: list, actions: [{ label: 'Abbrechen', value: false }, { label: 'Verschieben', value: true, primary: true }] });
    return ok ? { target } : null;
  }

  async function moveDialog(nb) {
    const res = await pickFolder('In Ordner verschieben', nb.folderId || null);
    if (!res) return;
    nb.folderId = res.target;
    await store.put('notebooks', nb);
    await reload(); // eine Karte landet dabei im Karteikarten-Ordner des Zielordners
  }

  async function exportNb(nb) {
    const pr = progress('PDF wird erstellt …');
    try {
      const pages = await store.pagesOf(nb);
      download(await exportPdf(pages, (i, n) => pr.set(`Seite ${i} von ${n}`, i / n)), safeName(nb.title) + '.pdf');
    } catch (err) {
      console.error(err);
      toast('Export fehlgeschlagen: ' + err.message);
    } finally { pr.close(); }
  }

  // ---------- Ordner ----------
  async function newFolder() {
    const name = await promptText('Neuer Ordner', '', 'Name des Ordners');
    if (!name) return;
    const f = { id: uid(), name, parentId: current, createdAt: Date.now() };
    await store.put('folders', f);
    folders.push(f);
    render();
  }

  function folderMenu(f, anchor) {
    if (isCardFolder(f)) {
      menu(anchor, [
        { icon: 'learn', label: 'Diese Karten lernen', onClick: () => { location.hash = 'lernen/' + f.id; } },
        trash.length ? { icon: 'trash', label: `Papierkorb (${trash.length}) …`, onClick: trashDialog } : null,
        notebooks.some(n => n.flag) ? { icon: 'help', label: `Nicht verstanden (${notebooks.filter(n => n.flag).length}) …`, onClick: flaggedDialog } : null,
        { sep: true },
        { icon: 'trash', label: 'Alle Karten löschen', danger: true, onClick: () => trashAllCards(f) },
      ]);
      return;
    }
    menu(anchor, [
      { icon: 'edit', label: 'Ordner umbenennen', onClick: async () => {
        const name = await promptText('Ordner umbenennen', f.name);
        if (name) { f.name = name; await store.put('folders', f); render(); }
      } },
      { icon: 'folder', label: 'Ordner verschieben', onClick: async () => {
        const res = await pickFolder('Ordner verschieben', parentOf(f), descendants(f.id));
        if (!res) return;
        f.parentId = res.target;
        await store.put('folders', f);
        render();
      } },
      { icon: 'search', label: 'Stichwortverzeichnis', onClick: () => { if (current !== f.id) go(f.id); showKeywords(); } },
      { icon: 'check', label: 'Offline-Check (Klausur)', onClick: () => offlineCheck(scopeNotesOf(f.id), f.name).then(() => reload()) },
      { icon: 'learn', label: 'Quiz mit Claude erstellen …', onClick: () => quizPrompt(f) },
      { icon: 'check', label: 'Lernplan (' + ([f.exam?.date ? 'Klausur ' + fmtExamDate(examOf(folders, f.id).at) : '', f.goal ? fmtGoal(f.goal) : ''].filter(Boolean).join(', ') || 'Klausur, Tagesziel') + ') …', onClick: () => examDialog(f) },
      { sep: true },
      { icon: 'file', label: 'Lange Seiten aufteilen …', onClick: async () => {
        const ids = descendants(f.id); // samt Unterordnern
        if (await splitDialog(notebooks.filter(n => ids.includes(n.folderId)))) await reload();
      } },
      trash.length ? { icon: 'trash', label: `Papierkorb (${trash.length}) …`, onClick: trashDialog } : null,
      notebooks.some(n => n.flag) ? { icon: 'help', label: `Nicht verstanden (${notebooks.filter(n => n.flag).length}) …`, onClick: flaggedDialog } : null,
      { sep: true },
      { icon: 'trash', label: 'Ordner löschen', danger: true, onClick: () => deleteFolder(f) },
    ]);
  }

  // Alle Karten eines Karteikarten-Ordners in den Papierkorb – der Ordner selbst bleibt (er gehört zum Fach;
  // früher wurde er mitgelöscht, dann fand Claude seine id nicht mehr)
  async function trashAllCards(f) {
    const list = cardsIn(f.id);
    if (!list.length) { toast('Hier liegen keine Karten.'); return; }
    if (!(await confirmDialog('Alle Karten löschen?', `${plural(list.length, 'Karteikarte', 'Karteikarten')} kommen in den Papierkorb (${TRASH_DAYS} Tage wiederherstellbar).`, 'Löschen', true))) return;
    for (const nb of list) await trashCard(nb);
    await reload();
    toast(`${plural(list.length, 'Karte', 'Karten')} im Papierkorb`);
  }

  async function deleteFolder(f) {
    const ids = descendants(f.id);
    const notes = notebooks.filter(n => ids.includes(n.folderId));
    const content = notes.length || ids.length > 1;
    const what = [ids.length > 1 ? plural(ids.length - 1, 'Unterordner', 'Unterordner') : '', notes.length ? plural(notes.length, 'Notiz', 'Notizen') : ''].filter(Boolean).join(' und ');
    const choice = isCardFolder(f) // Karteikarten-Ordner: Behalten ergibt keinen Sinn (er gehört zum Fach)
      ? await modal({
        title: 'Karteikarten löschen?',
        body: h('p', { class: 'muted' }, notes.length ? `${plural(notes.length, 'Karteikarte', 'Karteikarten')} werden mit ihrem Lernstand endgültig gelöscht.` : 'Der leere Karteikarten-Ordner wird entfernt.'),
        actions: [{ label: 'Abbrechen', value: null }, { label: 'Löschen', value: 'all', danger: true }],
      })
      : await modal({
        title: 'Ordner löschen?',
        body: h('p', { class: 'muted' }, content
          ? `„${f.name}“ enthält ${what}. Du kannst den Inhalt behalten (er wandert eine Ebene nach oben) oder alles endgültig löschen.`
          : `Der leere Ordner „${f.name}“ wird gelöscht.`),
        actions: content
          ? [{ label: 'Abbrechen', value: null }, { label: 'Inhalt behalten', value: 'keep' }, { label: 'Alles löschen', value: 'all', danger: true }]
          : [{ label: 'Abbrechen', value: null }, { label: 'Löschen', value: 'all', danger: true }],
      });
    if (!choice) return;
    const up = parentOf(f);
    if (choice === 'keep') {
      for (const s of subfolders(f.id)) {
        if (isCardFolder(s)) { // Karten in den Karteikarten-Ordner eine Ebene höher
          const target = await cardFolderFor(up);
          for (const c of cardsIn(s.id)) { c.folderId = target; await store.put('notebooks', c); }
          await store.del('folders', s.id);
        } else { s.parentId = up; await store.put('folders', s); }
      }
      for (const n of notesIn(f.id)) { n.folderId = up; await store.put('notebooks', n); }
      await store.del('folders', f.id);
    } else {
      const pr = notes.length > 5 ? progress('Wird gelöscht …') : null;
      for (let i = 0; i < notes.length; i++) { pr?.set(notes[i].title, i / notes.length); await deleteCard(notes[i]); }
      for (const id of ids) await store.del('folders', id);
      pr?.close();
    }
    if (ids.includes(current)) current = up;
    await reload();
    toast('Ordner gelöscht');
  }

  // ---------- Import ----------
  function importMenu(anchor) {
    menu(anchor, [
      { icon: 'download', label: 'OneNote vom PC holen …', onClick: pcImportDialog },
      { icon: 'file', label: 'PDF importieren', onClick: () => pickFiles('application/pdf,.pdf', true).then(fs => runImport(fs, current)) },
      { sep: true },
      { icon: 'upload', label: 'Backup wiederherstellen …', onClick: restoreBackup },
    ]);
  }

  // ---------- OneNote vom PC (konvertiert von onenote-export.bat, über den lokalen Server) ----------
  // Notizbuch → Ordner, Fach (Abschnitt) → Unterordner, jede OneNote-Seite → eigene Notiz
  const isOldImport = n => n.kind === 'onenote' && (n.source || '').startsWith('onenote:'); // erste Version: Abschnitt = Notizbuch

  async function pcImportDialog() {
    let index;
    try { index = await loadIndex(); } catch (err) { toast(err.message); return; }
    if (!index) {
      const online = location.protocol === 'https:'; // App läuft im Internet, nicht vom PC
      await modal({
        title: 'OneNote vom PC holen',
        body: h('div', { class: 'help' }, online
          ? [h('p', {}, 'Den OneNote-Export holt die App direkt von deinem PC – das klappt nur am PC selbst, und dort muss der Notizen-Server laufen (start.bat).'),
             h('p', {}, 'Nach dem Import und Abgleich kommen die Notizen automatisch auf deine anderen Geräte.')]
          : [h('p', {}, 'Auf dem PC wurde noch kein OneNote-Export gefunden.'),
             h('p', {}, 'Am PC muss einmal der OneNote-Export laufen (onenote-export.bat). Danach hier nochmal „OneNote vom PC holen“ wählen.')]),
      });
      return;
    }
    const known = new Set(notebooks.map(n => n.source).filter(Boolean));
    const isNew = p => !known.has('onenote-page:' + p.id);
    const pagesOf = n => n.sections.flatMap(s => s.pages);
    const old = notebooks.filter(isOldImport);
    let replace = old.length > 0;
    const chosen = new Set(index.notebooks.filter(n => pagesOf(n).some(isNew)).map(n => n.name));
    const rows = index.notebooks.map(n => {
      const all = pagesOf(n), fresh = all.filter(isNew).length;
      const status = fresh === all.length ? '' : fresh ? ` · ${fresh} neu` : ' · schon importiert';
      return h('label', { class: 'pick' },
        h('input', { type: 'checkbox', checked: chosen.has(n.name), disabled: !fresh, onchange: e => (e.target.checked ? chosen.add(n.name) : chosen.delete(n.name)) }),
        h('span', { class: 'grow' },
          h('b', {}, clean(n.name)),
          h('span', { class: 'muted small' }, `${plural(n.sections.length, 'Fach', 'Fächer')} · ${plural(all.length, 'Notiz', 'Notizen')}${status}`)));
    });
    const ok = await modal({
      title: 'OneNote vom PC holen',
      body: h('div', { class: 'help' },
        h('p', {}, 'Jedes Notizbuch wird ein Ordner, jedes Fach (Abschnitt) ein Unterordner und jede OneNote-Seite eine eigene Notiz.'),
        h('div', { class: 'picks' }, rows,
          old.length ? h('label', { class: 'pick' },
            h('input', { type: 'checkbox', checked: true, onchange: e => { replace = e.target.checked; } }),
            h('span', { class: 'grow' },
              h('b', {}, 'Bisherigen OneNote-Import ersetzen'),
              h('span', { class: 'muted small' }, `Die ${old.length} zusammengefassten Notizbücher vom ersten Import werden gelöscht. Was du darin geändert hast, geht verloren.`))) : null),
        h('p', { class: 'muted small' }, `Export vom ${new Date(index.exportedAt).toLocaleString('de-DE')}. Das iPad während des Imports bitte nicht sperren.`)),
      actions: [{ label: 'Abbrechen', value: false }, { label: 'Importieren', value: true, primary: true }],
    });
    if (!ok || (!chosen.size && !replace)) return;
    if (replace && old.length) await removeOldImport(old);

    const jobs = [];
    for (const n of index.notebooks) {
      if (!chosen.has(n.name)) continue;
      n.sections.forEach((s, si) => s.pages.forEach((p, pi) => { if (isNew(p)) jobs.push({ n, s, si, p, pi }); }));
    }
    if (jobs.length) await runPcImport(jobs);
    else await reload();
  }

  async function removeOldImport(old) {
    const pr = progress('Bisheriger Import wird entfernt …');
    for (let i = 0; i < old.length; i++) { pr.set(old[i].title, i / old.length); await store.deleteNotebook(old[i]); }
    // Ordner der ersten Version (Quelle "onenote:<Notizbuch>"); eigene Notizen darin wandern nach oben
    const gone = new Set(old.map(n => n.id));
    for (const f of folders.filter(x => (x.source || '').startsWith('onenote:'))) {
      for (const n of notebooks.filter(x => x.folderId === f.id && !gone.has(x.id))) { n.folderId = null; await store.put('notebooks', n); }
      await store.del('folders', f.id);
    }
    pr.close();
    [folders, notebooks] = await Promise.all([store.getAll('folders'), loadNotebooks()]);
  }

  async function runPcImport(jobs) {
    const pr = progress('OneNote wird importiert …');
    const cache = {};
    async function ensureFolder(key, name, parentId, extra = {}) {
      if (cache[key]) return cache[key];
      let f = folders.find(x => x.source === key);
      if (!f) {
        f = { id: 'of' + hid(key), name: clean(name) || 'Ohne Namen', parentId, source: key, createdAt: Date.now(), ...extra };
        await store.put('folders', f);
        folders.push(f);
      }
      return (cache[key] = f);
    }
    let done = 0, ok = 0;
    const tops = new Set(), imported = [];
    for (const { n, s, si, p, pi } of jobs) {
      try {
        const top = await ensureFolder('onenote-nb:' + n.name, n.name, null, { color: n.color });
        tops.add(top.id);
        const groups = [].concat(s.groups || []);
        let parent = top;
        for (let g = 0; g < groups.length; g++) parent = await ensureFolder(`onenote-grp:${n.name}/${groups.slice(0, g + 1).join('/')}`, groups[g], parent.id);
        const sec = await ensureFolder(`onenote-sec:${n.name}/${[...groups, s.name].join('/')}`, s.name, parent.id, { order: si, color: s.color });
        pr.set(`${clean(s.name)} › ${clean(p.title) || 'Ohne Titel'}  (${done + 1} von ${jobs.length})`, done / jobs.length);
        imported.push(await importPage(p, { folderId: sec.id, order: pi }));
        ok++;
      } catch (err) {
        console.error(err);
        toast(`Fehler bei „${clean(p.title) || s.name}“: ${err.message}`);
      }
      done++;
    }
    pr.close();
    if (tops.size === 1) current = [...tops][0];
    else if (tops.size > 1) current = null;
    try { current ? localStorage.setItem(FOLDER_KEY, current) : localStorage.removeItem(FOLDER_KEY); } catch { /* egal */ }
    await reload();
    toast(ok === jobs.length ? `${plural(ok, 'Notiz', 'Notizen')} importiert` : `${ok} von ${jobs.length} Notizen importiert`);
    // OneNote-Seiten sind oft eine einzige riesige „Rolle“. Die wird bei jeder Schreibpause als Ganzes gespeichert und
    // bei jedem Abgleich als Ganzes hochgeladen – in einzelne Seiten aufgeteilt bleibt beides klein und schnell.
    if (imported.length && await splitDialog(imported, { quiet: true })) await reload();
  }

  async function runImport(files, folderId) {
    if (!files?.length) return;
    const pr = progress('Importiere …');
    let ok = 0;
    for (const f of files) {
      try {
        await importPdf(f, { folderId, onProgress: (i, n) => pr.set(`${f.name} – Seite ${i} von ${n}`, i / n) });
        ok++;
      } catch (err) {
        console.error(err);
        toast(`Fehler bei ${f.name}: ${err.message}`);
      }
    }
    pr.close();
    await reload();
    if (ok) toast(ok === 1 ? 'Import abgeschlossen' : `${ok} PDFs importiert`);
  }

  // ---------- Backup ----------
  function restoreBackup() {
    pickFiles('application/json,.json').then(async ([f]) => {
      if (!f) return;
      const pr = progress('Backup wird eingelesen …');
      try { toast(`${await importBackup(f)} Notizen wiederhergestellt`); }
      catch (err) { console.error(err); toast('Fehler: ' + err.message); }
      finally { pr.close(); }
      await reload();
    });
  }

  // Karten mit „Nicht verstanden“: Claude erklärt sie (get_flagged_cards / resolve_flag)
  async function flaggedDialog() {
    const list = h('div', { class: 'trash-list' });
    const draw = async () => {
      const items = notebooks.filter(n => n.flag).sort((a, b) => b.flag.at - a.flag.at);
      if (!items.length) { list.replaceChildren(h('p', { class: 'muted' }, 'Keine Karten markiert.')); return; }
      list.replaceChildren(...await Promise.all(items.map(async nb => {
        const p = nb.occl ? null : await store.get('pages', nb.pageIds?.[0]);
        const t = nb.occl ? 'Abdeck-Karte' : (p?.texts || []).map(x => x.text).join(' ').replace(/\s+/g, ' ').trim() || 'Karte ohne Text';
        return h('div', { class: 'trash-row' },
          h('div', { class: 'grow' }, h('div', { class: 'trash-t' }, t),
            h('div', { class: 'muted small' }, `${folderPath(nb.folderId) || 'Oberste Ebene'}${nb.flag.note ? ` · „${nb.flag.note}“` : ''}`)),
          h('button', { class: 'btn', type: 'button', onclick: () => { location.hash = (nb.occl ? 'abdecken/' : 'nb/') + nb.id; } }, 'Öffnen'),
          h('button', { class: 'ibtn sm', type: 'button', title: 'Markierung entfernen', 'aria-label': 'Markierung entfernen', onclick: async () => { delete nb.flag; await store.put('notebooks', nb); await reload(); draw(); } }, icon('close')));
      })));
    };
    await draw();
    const prompt = 'Erklär mir bitte meine Karteikarten, die ich als „Nicht verstanden“ markiert habe (get_flagged_cards), und speichere die Erklärungen an den Karten (resolve_flag).';
    const res = await modal({
      title: 'Nicht verstanden',
      body: h('div', {}, h('p', { class: 'muted small' }, 'Diese Karten hast du beim Lernen markiert. Claude kann sie erklären – die Erklärung erscheint dann beim Lernen unter der Antwort.'), list),
      actions: [{ label: 'Auftrag für Claude kopieren', value: 'copy' }, { label: 'Schließen', value: null, primary: true }],
      onOpen: () => list.closest('.modal')?.classList.add('wide'),
    });
    if (res === 'copy') { try { await navigator.clipboard.writeText(prompt); toast('Kopiert – in Claude einfügen'); } catch { toast(prompt); } }
  }

  // Papierkorb: gelöschte Karteikarten wiederherstellen oder endgültig löschen
  async function trashDialog() {
    const list = h('div', { class: 'trash-list' });
    const fmt = t => new Date(t).toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit' });
    const frontText = async nb => {
      if (nb.occl) return 'Abdeck-Karte';
      const p = await store.get('pages', nb.pageIds?.[0]);
      const t = (p?.texts || []).map(x => x.text).join(' ').replace(/\s+/g, ' ').trim();
      return t || ((p?.images || []).length ? 'Karte mit Bild' : p?.strokes?.length ? 'Handschriftliche Karte' : 'Leere Karte');
    };
    let closeIt = null;
    const draw = async () => {
      const items = [...trash].sort((a, b) => b.trashedAt - a.trashedAt);
      if (!items.length) { list.replaceChildren(h('p', { class: 'muted' }, 'Der Papierkorb ist leer.')); return; }
      const rows = await Promise.all(items.map(async nb => {
        const left = Math.max(1, Math.ceil(TRASH_DAYS - (Date.now() - nb.trashedAt) / 864e5));
        return h('div', { class: 'trash-row' },
          h('div', { class: 'grow' },
            h('div', { class: 'trash-t' }, await frontText(nb)),
            h('div', { class: 'muted small' }, `${folderPath(nb.folderId) || 'Oberste Ebene'} · gelöscht am ${fmt(nb.trashedAt)} · endgültig in ${left} ${left === 1 ? 'Tag' : 'Tagen'}`)),
          h('button', { class: 'btn', type: 'button', onclick: async () => { await restoreCard(nb); await reload(); draw(); toast('Wiederhergestellt'); } }, 'Wiederherstellen'),
          h('button', { class: 'ibtn sm', type: 'button', title: 'Endgültig löschen', 'aria-label': 'Endgültig löschen', onclick: async () => {
            if (!(await confirmDialog('Endgültig löschen?', 'Die Karte und ihr Lernstand sind dann weg.', 'Löschen', true))) return;
            await deleteCard(nb); await reload(); draw();
          } }, icon('trash')));
      }));
      list.replaceChildren(...rows);
    };
    await draw();
    const res = await modal({
      title: 'Papierkorb',
      body: close => { closeIt = close; return h('div', {}, h('p', { class: 'muted small' }, `Gelöschte Karteikarten bleiben ${TRASH_DAYS} Tage hier und werden dann endgültig gelöscht.`), list); },
      actions: [{ label: 'Papierkorb leeren', value: 'empty', danger: true }, { label: 'Schließen', value: null, primary: true }],
      onOpen: () => list.closest('.modal')?.classList.add('wide'),
    });
    if (res === 'empty' && trash.length && (await confirmDialog('Papierkorb leeren?', `${plural(trash.length, 'Karte', 'Karten')} werden endgültig gelöscht.`, 'Leeren', true))) {
      const pr = progress('Papierkorb wird geleert …');
      const all = [...trash];
      for (let i = 0; i < all.length; i++) { pr.set('', i / all.length); await deleteCard(all[i]).catch(() => {}); }
      pr.close();
      await reload();
    }
  }

  function libMenu(anchor) {
    menu(anchor, [
      { icon: 'sync', label: 'Synchronisieren …', onClick: () => syncDialog(reload) },
      { icon: 'sparkle', label: 'Claude (MCP) …', onClick: () => claudeDialog(reload) },
      { icon: 'sparkle', label: 'KI in der App (Tutor, Bewertung) …', onClick: () => aiSettingsDialog() },
      { icon: 'upload', label: 'PDFs aus Safari …', onClick: () => inboxDialog(reload) },
      { icon: 'file', label: 'Speicher …', onClick: () => storageDialog(reload) },
      trash.length ? { icon: 'trash', label: `Papierkorb (${trash.length}) …`, onClick: trashDialog } : null,
      notebooks.some(n => n.flag) ? { icon: 'help', label: `Nicht verstanden (${notebooks.filter(n => n.flag).length}) …`, onClick: flaggedDialog } : null,
      { icon: 'card', label: 'Dieses Gerät: nur Karteikarten …', onClick: async () => {
        if (!(await confirmDialog('Nur Karteikarten auf diesem Gerät?', 'Gedacht fürs Handy: Die App startet mit einer einfachen Lern-Übersicht, und der Abgleich lädt nur noch Karteikarten (mit ihren Bildern) – keine Skripte und PDFs mehr. Zurück geht es dort über ⋯ → „Alles laden“.', 'Umstellen'))) return;
        await setCardsOnly(true);
        location.reload();
      } },
      { sep: true },
      { icon: 'download', label: 'Backup exportieren', onClick: async () => {
        const pr = progress('Backup wird erstellt …');
        try { download(await exportBackup(), `notizen-backup-${new Date().toISOString().slice(0, 10)}.json`); }
        catch (err) { console.error(err); toast('Fehler: ' + err.message); }
        finally { pr.close(); }
      } },
      { icon: 'upload', label: 'Backup wiederherstellen …', onClick: restoreBackup },
      { sep: true },
      { header: 'Version vom ' + versionLabel() },
      { icon: 'help', label: 'Über diese App', onClick: () => modal({
        title: 'Notizen',
        body: h('div', { class: 'help' },
          h('p', {}, 'Deine Notizen liegen auf diesem Gerät und funktionieren ohne Internet.'),
          h('p', {}, 'Mit ', h('b', {}, 'Synchronisieren'), ' (Anmeldung) werden sie über die Cloud mit deinen anderen Geräten abgeglichen. Ohne Cloud: ', h('b', {}, 'Backup exportieren'), ' und auf dem anderen Gerät ', h('b', {}, 'wiederherstellen'), '.'),
          h('p', { class: 'muted small' }, 'Tipp fürs iPad: In Safari „Teilen → Zum Home-Bildschirm“ – dann startet die App im Vollbild.')),
      }) },
    ]);
  }

  active = { reload, render, status: updateSyncButton };
  await reload();
  wrap.scrollTop = scrollPos.get(current || '') || 0; // zurück aus einer Notiz: an derselben Stelle weiter
  // PDFs aus dem Teilen-Menü (Kurzbefehl) abholen: gleich, beim Zurückholen der App und jede Minute
  const pollInbox = () => {
    if (document.visibilityState === 'visible') checkInbox().then(n => { if (n && active?.reload === reload) reload(); });
  };
  pollInbox();
  const inboxT = setInterval(pollInbox, 60000);
  document.addEventListener('visibilitychange', pollInbox);
  return () => {
    stopContent?.();
    clearTimeout(contentT);
    scrollPos.set(current || '', wrap.scrollTop);
    clearInterval(inboxT);
    document.removeEventListener('visibilitychange', pollInbox);
    coverEvents.removeEventListener('cover', onCover);
    coverIO?.disconnect();
    pauseCovers();
    if (active?.reload === reload) active = null;
    syncBtn = null;
  };
}
