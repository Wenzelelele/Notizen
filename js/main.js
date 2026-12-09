import { showLibrary } from './library.js';
import { openEditor } from './editor.js';
import { closeMenus, toast } from './ui.js';
import { startAutoSync } from './sync.js';
import { showReview } from './review.js';
import { showOcclusion } from './occlusion.js';
import { showQuiz } from './quiz.js';
import { versionLabel } from './version.js';
import { startClaude, showConsent } from './claude.js';
import { startPending } from './pending.js';
import { showPhone } from './phone.js';
import { isCardsOnly, isPhone, setCardsOnly } from './sync.js';
import { store } from './store.js';

const app = document.getElementById('app');
// Claude verbindet sich gerade (Anmeldung über Supabase, siehe claude.js): nur die Zustimmungsseite zeigen
const consentId = new URLSearchParams(location.search).get('authorization_id');
let destroy = null, seq = 0, routes = 0;

async function route() {
  const my = ++seq;
  closeMenus();
  // Dauert der Wechsel spürbar (große Notiz laden, speichern), zeigt ein Laufbalken am oberen Rand, dass die
  // Berührung angekommen ist – bis dahin steht noch die alte Ansicht da
  routes++;
  const wait = setTimeout(() => document.body.classList.add('routing'), 120);
  try {
    if (destroy) { const d = destroy; destroy = null; await d(); } // speichert u. a. die offene Notiz
    if (updateReady && !busy()) { applyUpdate(); return; }
    const m = location.hash.match(/^#nb\/(.+)$/), quiz = location.hash.match(/^#quiz\/(.+)$/), lern = location.hash.match(/^#lernen(?:\/(.+))?$/), occl = location.hash.match(/^#abdecken\/(.+)$/);
    const d = m ? await openEditor(app, decodeURIComponent(m[1]))
      : lern ? await showReview(app, lern[1] ? decodeURIComponent(lern[1]) : null)
      : occl ? await showOcclusion(app, decodeURIComponent(occl[1]))
      : quiz ? await showQuiz(app, decodeURIComponent(quiz[1]))
      : (await isCardsOnly()) ? await showPhone(app) // Handy: nur Karteikarten
      : await showLibrary(app);
    if (my !== seq) { await d?.(); return; }
    destroy = d;
  } finally {
    clearTimeout(wait);
    if (--routes === 0) document.body.classList.remove('routing');
  }
}

if (!consentId) addEventListener('hashchange', route);
// iPad: Ohne (irgendeinen) Berührungs-Lauscher zeigt Safari den gedrückten Zustand von Knöpfen (:active) nicht an
document.addEventListener('touchstart', () => {}, { passive: true });
// iPad: Safari-eigenes Zoomen der ganzen Seite verhindern (wir zoomen selbst)
document.addEventListener('gesturestart', e => e.preventDefault());
// Browser bitten, die Notizen nicht bei Speicherknappheit automatisch zu löschen
navigator.storage?.persist?.().catch(() => {});
// Offline-Fähigkeit, sobald die App im Internet (https) läuft – nicht beim Entwickeln am PC.
// Updates: Der Service Worker holt eine neue Version im Hintergrund. Steht sie bereit, lädt die App sich neu –
// sofort, wenn keine Notiz offen ist, sonst beim nächsten Wechsel zur Übersicht (dann ist alles gespeichert).
let updateReady = false;
const busy = () => /^#(nb|abdecken|quiz)\//.test(location.hash);
function applyUpdate() {
  try { sessionStorage.setItem('notizen.updated', '1'); } catch { /* egal */ }
  location.reload();
}
if ('serviceWorker' in navigator && location.protocol === 'https:') {
  let hadController = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController) { hadController = true; return; } // Erstinstallation: es läuft schon die neueste Version
    if (updateReady) return;
    updateReady = true;
    if (!busy()) applyUpdate();
  });
  // updateViaCache: sw.js selbst nie aus dem Browser-Cache prüfen, sonst merkt das iPad Updates erst Minuten später
  navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then(reg => {
    // iPad: Die App wird oft nur aus dem Hintergrund geholt statt neu gestartet – dann auch nach Updates schauen
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') reg.update().catch(() => {}); });
  }).catch(() => {});
}
// Erster Start auf einem Handy (noch keine Daten): nur Karteikarten laden – Skripte und PDFs bleiben in der Cloud
async function initDevice() {
  try {
    if ((await store.getMeta('cardsOnly')) != null) return;
    const any = (await store.getAll('notebooks')).length > 0;
    await setCardsOnly(isPhone() && !any);
  } catch { /* egal */ }
}
if (consentId) showConsent(app, consentId);
else initDevice().then(() => {
  startAutoSync();
  startClaude();
  startPending();
  route().then(() => {
    try {
      if (!sessionStorage.getItem('notizen.updated')) return;
      sessionStorage.removeItem('notizen.updated');
      toast('App aktualisiert – Version vom ' + versionLabel());
    } catch { /* egal */ }
  });
});
