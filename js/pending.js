// Bilder, die Claude für Karteikarten bestellt hat (MCP create_cards), hier auf dem Gerät fertig machen:
// - { kind: 'crop', noteId, pageId, rect }: Ausschnitt einer Skriptseite – gezeichnet wie „Für Claude markieren“
//   (renderPage: PDF-Folie, Bilder, Handschrift), bis 1600 px breit, unter dem schon vorgesehenen key
// - { kind: 'svg' }: das hochgeladene SVG als PNG (Browser zeichnen SVG selbst; MCP-Clients und PDF-Export nicht)
// Die Karte trägt pendingImages: true. Was noch nicht geht (Quellseite oder PDF noch nicht auf dem Gerät),
// bleibt stehen und wird beim nächsten Abgleich erneut versucht. Zwei Geräte gleichzeitig schaden nicht:
// beide schreiben dasselbe Bild.
import { store, uid } from './store.js';
import { renderPage } from './cards.js';
import { bgBlob, loadImage, encodeImage } from './pdfio.js';
import { syncEvents } from './sync.js';

let running = false, again = false;

export async function finishPending() {
  if (running) { again = true; return; }
  if (/^#(nb|abdecken)\//.test(location.hash)) return; // beim Schreiben nicht dazwischenfunken – danach weiter
  running = true;
  try {
    const nbs = (await store.getAll('notebooks')).filter(n => n.pendingImages);
    for (const nb of nbs) await finishCard(nb).catch(err => console.warn('Kartenbild', nb.id, err));
  } finally {
    running = false;
    if (again) { again = false; setTimeout(finishPending, 2000); }
  }
}

async function finishCard(nb) {
  let open = 0;
  if (nb.occl?.image?.pending) { // Abdeck-Karte: ein Bild für die ganze Gruppe (gleicher key)
    const im = nb.occl.image;
    const done = (await store.getBlob(im.key)) ? (({ pending, ...rest }) => rest)(im) : await make(im);
    if (done) {
      const cur = await store.get('notebooks', nb.id);
      if (cur?.occl) { cur.occl = { ...cur.occl, image: done }; delete cur.pendingImages; await store.put('notebooks', cur); }
    }
    return;
  }
  for (const pid of nb.pageIds || []) {
    const page = await store.get('pages', pid);
    if (!page) { open++; continue; } // Seite noch nicht abgeglichen
    let changed = false;
    const images = [];
    for (const im of page.images || []) {
      if (!im.pending) { images.push(im); continue; }
      const done = await make(im);
      if (done) { images.push(done); changed = true; } else { images.push(im); open++; }
    }
    if (changed) await store.put('pages', { ...page, images, updatedAt: Date.now() });
  }
  if (!open) {
    const cur = await store.get('notebooks', nb.id);
    if (cur?.pendingImages) { delete cur.pendingImages; await store.put('notebooks', cur); }
  }
}

// fertiges Bild-Objekt (ohne pending) oder null = später nochmal
async function make(im) {
  const p = im.pending;
  if (p.kind === 'crop') {
    const src = await store.get('pages', p.pageId);
    if (!src) return null;
    if (src.bg && !(await bgBlob(src))) return null; // Folie (PDF) noch nicht da
    const r = p.rect || { x: 0, y: 0, w: 1, h: 1 };
    const region = { x: r.x * src.w, y: r.y * src.h, w: r.w * src.w, h: r.h * src.h };
    const c = await renderPage(src, { scale: Math.min(2.5, 1600 / Math.max(region.w, region.h * 0.75)), region });
    const blob = await encodeImage(c, 0.9, 0.9, true); // JPEG: versteht auch Claude (read_card)
    c.width = c.height = 0;
    if (!blob) return null;
    await store.putBlob(im.key, blob);
    const { pending, ...rest } = im;
    return rest;
  }
  if (p.kind === 'svg') {
    const svg = await store.getBlob(im.key);
    if (!svg) return null;
    const typed = svg.type === 'image/svg+xml' ? svg : new Blob([await svg.text()], { type: 'image/svg+xml' });
    const img = await loadImage(typed);
    const w0 = img.width || 400, h0 = img.height || 300, k = Math.min(4, 1600 / Math.max(w0, h0));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w0 * k)); c.height = Math.max(1, Math.round(h0 * k));
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.drawImage(img, 0, 0, c.width, c.height);
    img.close?.();
    const png = await new Promise(res => c.toBlob(res, 'image/png'));
    c.width = c.height = 0;
    if (!png) return null;
    const key = 'img_' + uid();
    await store.putBlob(key, png);
    await store.delBlob(im.key).catch(() => {});
    const { pending, ...rest } = im;
    return { ...rest, key };
  }
  return null;
}

let started = false;
export function startPending() {
  if (started) return;
  started = true;
  syncEvents.addEventListener('received', () => setTimeout(finishPending, 1500));
  addEventListener('hashchange', () => setTimeout(finishPending, 1500));
  setTimeout(finishPending, 5000);
}
