// Tutor zur Folie: Gespräch mit Claude über eine Seite (Bild + Text der Folie). Braucht den API-Schlüssel (ai.js).
import { h, icon, modal, toast } from './ui.js';
import { renderPage } from './cards.js';
import { docsFor } from './find.js';
import { hasKey, tutorReply, aiSettingsDialog } from './ai.js';

const SUGGEST = ['Erklär mir die Folie einfach', 'Gib mir ein Beispiel aus der Praxis', 'Was davon ist klausurrelevant?', 'Stell mir eine Prüfungsfrage dazu'];

// Folie als JPEG (Base64) für Claude: höchstens ~1400 px breit – reicht zum Lesen, hält die Anfrage klein
// region: sichtbarer Ausschnitt (lange OneNote-Seiten), sonst der obere Teil der Seite
async function slideImage(page, region) {
  try {
    const r = region || { x: 0, y: 0, w: page.w, h: Math.min(page.h, page.w * 1.6) };
    const scale = Math.min(2, 1400 / r.w);
    const c = await renderPage(page, { scale, region: r });
    const url = c.toDataURL('image/jpeg', 0.8);
    c.width = c.height = 0;
    return url.slice(url.indexOf(',') + 1);
  } catch (err) { console.warn('Tutor: Folienbild', err); return null; }
}

// page: Seite (oder null); question: erste Frage (sonst Vorschläge)
export async function openTutor({ page = null, region = null, title = '', question = '' } = {}) {
  if (!hasKey()) { await aiSettingsDialog(); if (!hasKey()) return; }
  const [image, slideText] = page
    ? await Promise.all([slideImage(page, region), docsFor([page]).then(r => r.docs[0]?.raw || '').catch(() => '')])
    : [null, ''];
  const msgs = []; // { role, content }
  const log = h('div', { class: 'tt-log' });
  const input = h('textarea', { class: 'input tt-input', rows: 2, placeholder: 'Frag etwas zur Folie …' });
  const sendBtn = h('button', { class: 'btn primary', type: 'button', onclick: () => send(input.value) }, 'Fragen');
  input.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); e.stopPropagation(); send(input.value); } });
  const chips = h('div', { class: 'tt-chips' }, SUGGEST.map(s => h('button', { class: 'chip', type: 'button', onclick: () => send(s) }, s)));
  let busy = false;
  const bubble = (role, text) => {
    const el = h('div', { class: 'tt-msg ' + role }, text);
    log.append(el);
    log.scrollTop = log.scrollHeight;
    return el;
  };
  async function send(text) {
    text = text.trim();
    if (!text || busy) return;
    busy = true;
    sendBtn.disabled = true;
    chips.remove();
    input.value = '';
    bubble('user', text);
    msgs.push({ role: 'user', content: text });
    const out = bubble('ai', '…');
    try {
      const reply = await tutorReply({ slideText, image, messages: msgs, onText: t => { out.textContent = t; log.scrollTop = log.scrollHeight; } });
      out.textContent = reply;
      msgs.push({ role: 'assistant', content: reply });
    } catch (err) {
      out.remove();
      msgs.pop();
      toast(err.message);
    } finally { busy = false; sendBtn.disabled = false; input.focus({ preventScroll: true }); }
  }
  const p = modal({
    title: 'Tutor' + (title ? ' – ' + title : ''),
    body: h('div', { class: 'tt' },
      page ? h('p', { class: 'muted small' }, 'Claude sieht die Folie (Bild und Text) und beantwortet Fragen dazu.') : null,
      log, chips, h('div', { class: 'tt-row' }, input, sendBtn)),
    actions: [{ label: 'Schließen', value: null }],
  });
  [...document.querySelectorAll('.modal')].at(-1)?.classList.add('wide');
  if (question) send(question); else input.focus({ preventScroll: true });
  return p;
}
