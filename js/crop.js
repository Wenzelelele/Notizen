// Bild zuschneiden: Dialog mit dem Bild und einem Rahmen (Ecken und Kanten ziehen, innen verschieben).
// Liefert den Ausschnitt als Anteile { x, y, w, h } (0..1) oder null (abgebrochen).
import { h, modal } from './ui.js';

const MIN = 0.03; // kleinster Ausschnitt (Anteil der Kante)
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

export async function cropDialog(blob) {
  const url = URL.createObjectURL(blob);
  let r = { x: 0, y: 0, w: 1, h: 1 };
  const img = h('img', { class: 'crop-img', src: url, alt: '', draggable: 'false' });
  const shade = ['t', 'b', 'l', 'r'].map(s => h('div', { class: 'crop-shade ' + s }));
  const grips = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'].map(c => h('div', { class: 'crop-grip ' + c, 'data-c': c }));
  const frame = h('div', { class: 'crop-frame', 'data-c': 'move' }, h('i', { class: 'crop-third v' }), h('i', { class: 'crop-third h' }), ...grips);
  const stage = h('div', { class: 'crop-stage' }, img, ...shade, frame);
  const pc = v => v * 100 + '%';
  const draw = () => {
    Object.assign(frame.style, { left: pc(r.x), top: pc(r.y), width: pc(r.w), height: pc(r.h) });
    Object.assign(shade[0].style, { left: 0, top: 0, width: '100%', height: pc(r.y) });
    Object.assign(shade[1].style, { left: 0, top: pc(r.y + r.h), width: '100%', height: pc(1 - r.y - r.h) });
    Object.assign(shade[2].style, { left: 0, top: pc(r.y), width: pc(r.x), height: pc(r.h) });
    Object.assign(shade[3].style, { left: pc(r.x + r.w), top: pc(r.y), width: pc(1 - r.x - r.w), height: pc(r.h) });
  };
  draw();

  // Ziehen: Ecke/Kante bewegt die betroffenen Seiten, innen verschiebt den Rahmen
  let drag = null;
  stage.addEventListener('pointerdown', e => {
    const c = e.target.closest('[data-c]')?.dataset.c;
    if (!c || drag) return;
    e.preventDefault();
    stage.setPointerCapture(e.pointerId);
    const b = stage.getBoundingClientRect();
    drag = { id: e.pointerId, c, b, x0: e.clientX, y0: e.clientY, r0: { ...r } };
  });
  stage.addEventListener('pointermove', e => {
    if (!drag || e.pointerId !== drag.id) return;
    const { c, b, r0 } = drag, dx = (e.clientX - drag.x0) / b.width, dy = (e.clientY - drag.y0) / b.height;
    if (c === 'move') { r = { ...r0, x: clamp(r0.x + dx, 0, 1 - r0.w), y: clamp(r0.y + dy, 0, 1 - r0.h) }; draw(); return; }
    let x0 = r0.x, y0 = r0.y, x1 = r0.x + r0.w, y1 = r0.y + r0.h;
    if (c.includes('w')) x0 = clamp(x0 + dx, 0, x1 - MIN);
    if (c.includes('e')) x1 = clamp(x1 + dx, x0 + MIN, 1);
    if (c.includes('n')) y0 = clamp(y0 + dy, 0, y1 - MIN);
    if (c.includes('s')) y1 = clamp(y1 + dy, y0 + MIN, 1);
    r = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
    draw();
  });
  const end = e => { if (drag && e.pointerId === drag.id) drag = null; };
  stage.addEventListener('pointerup', end);
  stage.addEventListener('pointercancel', end);

  try {
    const res = await modal({
      title: 'Bild zuschneiden',
      body: h('div', { class: 'crop-wrap' }, stage,
        h('div', { class: 'crop-foot' },
          h('span', { class: 'muted small grow' }, 'Ecken und Kanten ziehen – innen verschiebt den Ausschnitt.'),
          h('button', { class: 'linkbtn', type: 'button', onclick: () => { r = { x: 0, y: 0, w: 1, h: 1 }; draw(); } }, 'Ganzes Bild'))),
      actions: [
        { label: 'Abbrechen', value: null },
        { label: 'Zuschneiden', value: 'ok', primary: true },
      ],
      onOpen: () => stage.closest('.modal')?.classList.add('wide', 'crop-modal'),
    });
    if (res !== 'ok' || (r.w > 0.995 && r.h > 0.995)) return null;
    return r;
  } finally { URL.revokeObjectURL(url); }
}

// Ausschnitt aus der Bilddatei schneiden (volle Auflösung). Liefert { canvas, w, h }.
export function cropCanvas(bmp, r) {
  const W = bmp.width, H = bmp.height;
  const sx = Math.round(r.x * W), sy = Math.round(r.y * H);
  const sw = Math.max(1, Math.min(W - sx, Math.round(r.w * W))), sh = Math.max(1, Math.min(H - sy, Math.round(r.h * H)));
  const c = document.createElement('canvas');
  c.width = sw; c.height = sh;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, sw, sh);
  ctx.drawImage(bmp, sx, sy, sw, sh, 0, 0, sw, sh);
  return c;
}
