// Handy-Startseite (Gerät „nur Karteikarten“, siehe sync.js): was heute dran ist, je Fach, und ein großer
// Lernen-Knopf. Auf dem Handy liegen nur die Karteikarten (samt Bildern), keine Skripte – die bleiben in der Cloud.
import { store } from './store.js';
import { h, icon, menu, toast, confirmDialog } from './ui.js';
import { collect, planGroup, fmtDaysLeft, fmtExamDate, fmtGoal } from './exam.js';
import { syncDialog, syncEvents, syncStatus, setCardsOnly } from './sync.js';
import { currentUser } from './cloud.js';
import { versionLabel } from './version.js';

const ABC = new Intl.Collator('de', { numeric: true, sensitivity: 'base' });

export async function showPhone(root) {
  const body = h('div', { class: 'ph-body' });
  const syncBtn = h('button', { class: 'ibtn', title: 'Abgleichen', 'aria-label': 'Abgleichen', onclick: () => syncDialog(draw) }, icon('sync'));
  const wrap = h('div', { class: 'phone' },
    h('header', { class: 'ph-head' },
      h('div', { class: 'ph-title' }, 'Karteikarten'),
      h('div', { class: 'grow' }),
      syncBtn,
      h('button', { class: 'ibtn', title: 'Mehr', 'aria-label': 'Mehr', onclick: e => more(e.currentTarget) }, icon('more'))),
    body);
  root.replaceChildren(wrap);

  async function draw() {
    const [folders, all, last] = await Promise.all([store.getAll('folders'), store.getAll('notebooks'), store.getMeta('lastSync')]);
    const byId = new Map(folders.map(f => [f.id, f]));
    const notebooks = all.filter(n => !n.trashedAt);
    const cards = notebooks.filter(n => n.kind === 'card');
    if (!cards.length) {
      body.replaceChildren(h('section', { class: 'ph-hero ph-welcome' },
        h('h2', {}, 'Karteikarten am Handy'),
        h('p', {}, currentUser()
          ? (last ? 'Noch keine Karteikarten. Leg sie am iPad an oder lass Claude welche erstellen – sie erscheinen hier nach dem Abgleich.' : 'Gleich geht’s los: Deine Karteikarten werden geladen.')
          : 'Melde dich mit deinem Notizen-Konto an. Auf dem Handy werden nur deine Karteikarten geladen – Skripte und PDFs bleiben in der Cloud und kosten hier keinen Speicher.'),
        h('button', { class: 'btn primary ph-go', onclick: () => syncDialog(draw) }, currentUser() ? 'Jetzt abgleichen' : 'Anmelden und Karten laden')));
      return;
    }
    const groups = collect(folders, notebooks), plans = groups.map(g => planGroup(g));
    const total = plans.reduce((s, p) => s + p.total, 0);
    const reviews = plans.reduce((s, p) => s + p.reviews.length, 0), news = plans.reduce((s, p) => s + p.news.length, 0);
    // Fächer: Ordner mit Termin/Tagesziel als eigenes Fach, sonst der Ordner, in dem der Karteikarten-Ordner liegt
    const subjectOf = fid => { const f = byId.get(fid); return f ? (f.kind === 'cards' ? (byId.has(f.parentId) ? f.parentId : null) : f.id) : null; };
    const rows = new Map();
    const row = (id, extra = {}) => {
      if (!rows.has(id)) rows.set(id, { id, name: id ? byId.get(id)?.name || 'Ordner' : 'Ohne Ordner', due: 0, cards: 0, ...extra });
      return rows.get(id);
    };
    groups.forEach((g, k) => {
      const p = plans[k];
      if (g.key) {
        const r = row(g.key, { ex: g.ex, goal: g.goal });
        r.due += p.total;
        r.cards += g.items.length;
        return;
      }
      const inPlan = new Set([...p.reviews, ...p.news]);
      for (const it of g.items) {
        const r = row(subjectOf(it.card ? it.card.folderId : it.quiz?.folderId));
        r.cards++;
        if (inPlan.has(it)) r.due++;
      }
    });
    const list = [...rows.values()].sort((a, b) => (b.due > 0) - (a.due > 0) || (a.ex?.at ?? Infinity) - (b.ex?.at ?? Infinity) || ABC.compare(a.name, b.name));
    const flagged = cards.filter(n => n.flag).length, paused = cards.filter(n => n.suspended).length;
    body.replaceChildren(...[
      h('section', { class: 'ph-hero' + (total ? '' : ' done') },
        h('div', { class: 'ph-big' }, String(total)),
        h('div', { class: 'ph-sub' }, total ? `${total === 1 ? 'Karte' : 'Karten'} heute dran` : 'Für heute alles erledigt'),
        total ? h('div', { class: 'muted small' }, [reviews ? `${reviews} wiederholen` : '', news ? `${news} neu` : ''].filter(Boolean).join(' · ')) : null,
        total ? h('button', { class: 'btn primary ph-go', onclick: () => { location.hash = 'lernen'; } }, icon('learn'), 'Lernen') : null),
      h('h3', { class: 'sec-title' }, 'Fächer'),
      h('div', { class: 'ph-list' }, list.map(r => h('button', { class: 'ph-subj', type: 'button', onclick: () => { location.hash = r.id ? 'lernen/' + r.id : 'lernen'; } },
        h('div', { class: 'grow' },
          h('div', { class: 'ph-name' }, r.name),
          h('div', { class: 'muted small' }, [`${r.cards} ${r.cards === 1 ? 'Karte' : 'Karten'}`,
            r.ex ? `Klausur ${fmtDaysLeft(r.ex)} (${fmtExamDate(r.ex.at)})` : '', r.goal ? fmtGoal(r.goal) : ''].filter(Boolean).join(' · '))),
        r.due ? h('span', { class: 'badge' }, String(r.due)) : h('span', { class: 'ph-check' }, icon('check'))))),
      flagged ? h('p', { class: 'muted small ph-note' }, `${flagged} ${flagged === 1 ? 'Karte' : 'Karten'} als „Nicht verstanden“ markiert – frag Claude: „Erklär mir meine unklaren Karten“.`) : null,
      h('p', { class: 'muted small ph-note' }, [`${cards.length} Karteikarten auf diesem Handy`, paused ? `${paused} pausiert` : '',
        last ? 'abgeglichen ' + new Date(last).toLocaleString('de-DE', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : ''].filter(Boolean).join(' · '))].filter(Boolean));
  }

  function more(anchor) {
    menu(anchor, [
      { icon: 'sync', label: 'Jetzt abgleichen', onClick: () => syncDialog(draw) },
      { icon: 'folder', label: 'Alles laden (auch Skripte) …', onClick: async () => {
        if (!(await confirmDialog('Alles auf dieses Gerät laden?', 'Dann lädt der Abgleich auch alle Notizen, Skripte und PDFs herunter – das kann viel Speicher und Zeit kosten. Auf dem Handy reichen meist die Karteikarten.', 'Alles laden'))) return;
        await setCardsOnly(false);
        toast('Beim nächsten Abgleich wird alles geladen');
        location.reload();
      } },
      { sep: true },
      { header: 'Version vom ' + versionLabel() },
    ]);
  }

  const onSync = () => { syncBtn.classList.toggle('spin', syncStatus().state === 'busy'); };
  const onRecv = () => draw();
  syncEvents.addEventListener('status', onSync);
  syncEvents.addEventListener('received', onRecv);
  await draw();
  return () => {
    syncEvents.removeEventListener('status', onSync);
    syncEvents.removeEventListener('received', onRecv);
  };
}
