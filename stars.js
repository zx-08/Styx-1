// A small star figure for each name. The same name always draws the same figure.
const NS = 'http://www.w3.org/2000/svg';

function el(tag, attributes) {
  const node = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attributes)) node.setAttribute(k, v);
  return node;
}

function seeded(text) {
  let h = 2166136261;
  for (const c of text) h = Math.imul(h ^ c.codePointAt(0), 16777619);
  return () => {
    h = Math.imul(h ^ (h >>> 15), 2246822507);
    h = Math.imul(h ^ (h >>> 13), 3266489909);
    return ((h ^= h >>> 16) >>> 0) / 4294967296;
  };
}

export function sigil(name) {
  const svg = el('svg', { viewBox: '0 0 40 40', class: 'sigil', 'aria-hidden': 'true' });
  svg.append(el('circle', { cx: 20, cy: 20, r: 19, class: 'orb' }));
  if (name === 'Admin') {
    svg.classList.add('admin');
    svg.append(el('path', { class: 'star', d: 'M20 5L22.6 16.2L31 9L23.8 17.4L35 20L23.8 22.6L31 31L22.6 23.8L20 35L17.4 23.8L9 31L16.2 22.6L5 20L16.2 17.4L9 9L17.4 16.2Z' }));
    return svg;
  }
  const random = seeded(name), points = [];
  const wanted = 4 + Math.floor(random() * 3);
  for (let tries = 0; points.length < wanted && tries < 300; tries++) {
    const x = 8 + random() * 24, y = 8 + random() * 24;
    if (Math.hypot(x - 20, y - 20) < 14 && points.every(p => Math.hypot(p[0] - x, p[1] - y) > 6.5)) points.push([x, y]);
  }
  points.sort((a, b) => a[0] - b[0]);
  svg.append(el('polyline', { class: 'link', points: points.map(p => p.map(n => n.toFixed(1)).join(',')).join(' ') }));
  const bright = Math.floor(random() * points.length);
  points.forEach(([cx, cy], i) => svg.append(el('circle', {
    cx: cx.toFixed(1), cy: cy.toFixed(1), r: i === bright ? 2.6 : 1.5, class: 'star',
  })));
  return svg;
}
