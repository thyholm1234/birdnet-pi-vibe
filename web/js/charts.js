// Dependency-free SVG charts.
import { html, raw, num, shortDate, esc } from "./util.js";

/** Vertical bars with an optional line (e.g. detections + species per day). */
export function barChart(values, { labels = [], line = null, height = 160, title = "", labelEvery = 1, href = null } = {}) {
  const w = 600, h = height, pad = { t: 10, r: 4, b: 22, l: 30 };
  const max = Math.max(1, ...values);
  const lmax = line ? Math.max(1, ...line) : 1;
  const bw = (w - pad.l - pad.r) / Math.max(1, values.length);
  const y = (v) => pad.t + (h - pad.t - pad.b) * (1 - v / max);
  let bars = "";
  values.forEach((v, i) => {
    const x = pad.l + i * bw;
    const label = labels[i] ?? "";
    const rect = `<rect class="bar" x="${(x + bw * 0.12).toFixed(1)}" y="${y(v).toFixed(1)}" width="${(bw * 0.76).toFixed(1)}" height="${(h - pad.b - y(v)).toFixed(1)}" rx="2"><title>${esc(label)}: ${num(v)}</title></rect>`;
    bars += href ? `<a href="${esc(href(i))}" data-link>${rect}</a>` : rect;
  });
  let axis = "";
  labels.forEach((l, i) => {
    if (i % labelEvery !== 0) return;
    axis += `<text class="axis" x="${(pad.l + i * bw + bw / 2).toFixed(1)}" y="${h - 6}" text-anchor="middle">${esc(l)}</text>`;
  });
  const ticks = [0, 0.5, 1].map((f) => {
    const v = Math.round(max * f);
    return `<line class="grid-line" x1="${pad.l}" x2="${w - pad.r}" y1="${y(v)}" y2="${y(v)}"/><text class="axis" x="${pad.l - 6}" y="${y(v) + 3}" text-anchor="end">${num(v)}</text>`;
  }).join("");
  let path = "";
  if (line) {
    const ly = (v) => pad.t + (h - pad.t - pad.b) * (1 - v / lmax);
    path = `<path class="line" d="${line.map((v, i) => `${i ? "L" : "M"}${(pad.l + i * bw + bw / 2).toFixed(1)},${ly(v).toFixed(1)}`).join("")}"/>`;
  }
  return html`<svg class="chart" viewBox="0 0 ${w} ${h}" role="img" aria-label="${title}">${raw(ticks + bars + path + axis)}</svg>`;
}

export function dailySeries(daily, days) {
  const map = new Map(daily.map((d) => [d.date, d]));
  const out = [];
  const end = new Date();
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(end.getFullYear(), end.getMonth(), end.getDate() - i);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    out.push({ date: key, label: shortDate(key), ...(map.get(key) || { count: 0, species: 0 }) });
  }
  return out;
}

/** Horizontal bars (top species). */
export function hBars(items, { href } = {}) {
  const max = Math.max(1, ...items.map((i) => i.count));
  return html`<div class="hbars">${items.map((i) => html`
    <a class="hbar" href="${href ? href(i) : "#"}" data-link>
      <span>${i.com}</span><span class="num muted">${num(i.count)}</span>
      <span class="track"><span data-p="${(i.count / max).toFixed(3)}"></span></span>
    </a>`)}</div>`;
}

/** Apply data-p values as CSS custom properties (CSP forbids inline style attributes). */
export function hydrateBars(root) {
  for (const el of root.querySelectorAll("[data-p]")) el.style.setProperty("--p", el.dataset.p);
}
