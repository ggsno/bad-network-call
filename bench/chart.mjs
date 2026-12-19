// README 첫 화면용 결과 그림(docs/results-chart.svg)을 만든다.
// 숫자는 report.mjs와 같은 계산(metrics.mjs)에서 나오고, 자릿수도 report 표와 같다.
// 사용: node bench/chart.mjs
import fs from 'node:fs';
import path from 'node:path';
import { groupRuns, values, mean, sd } from './metrics.mjs';

const root = path.join(import.meta.dirname, '..');
const load = (f) => groupRuns(JSON.parse(fs.readFileSync(path.join(root, 'results', f + '.json'), 'utf8')));
const stat = (groups, key, k, digits) => {
  const v = values(groups[key], k);
  return { m: mean(v), s: sd(v), label: mean(v).toFixed(digits), n: v.length };
};

const RESULT_A = 'run-1797336728796'; // 현재 tuned(우선순위 없음) 4개 시나리오
const RESULT_B = 'run-1797334944373'; // congested 원인 분리 2
const A = load(RESULT_A), B = load(RESULT_B);

const C = { surface: '#ffffff', text: '#191919', sub: '#666666', grid: '#e6e6e6', base: '#9c9c9c', change: '#257de0', whisker: '#444444' };
const W = 800, H = 356, top = 78, plotH = 190, bottom = top + plotH;
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');
const out = [];
const text = (x, y, s, o = {}) => out.push(`<text x="${x}" y="${y}" font-size="${o.size ?? 12}" fill="${o.fill ?? C.text}" text-anchor="${o.anchor ?? 'middle'}"${o.bold ? ' font-weight="600"' : ''}>${esc(s)}</text>`);
// 위쪽만 4px 둥근 막대(바닥은 직각)
const bar = (x, w, y, h, fill) => {
  const r = Math.min(4, h);
  out.push(`<path d="M${x},${bottom} V${y + r} Q${x},${y} ${x + r},${y} H${x + w - r} Q${x + w},${y} ${x + w},${y + r} V${bottom} Z" fill="${fill}"/>`);
};

function panel({ x0, width, title, subtitle, max, ticks, unit, items, source }) {
  const y = (v) => bottom - (v / max) * plotH;
  text(x0, 24, title, { anchor: 'start', size: 15, bold: true });
  text(x0, 44, subtitle, { anchor: 'start', size: 12, fill: C.sub });
  for (const t of ticks) {
    out.push(`<line x1="${x0 + 34}" x2="${x0 + width}" y1="${y(t)}" y2="${y(t)}" stroke="${C.grid}" stroke-width="1"/>`);
    text(x0 + 28, y(t) + 4, t, { anchor: 'end', size: 11, fill: C.sub });
  }
  text(x0, top - 14, unit, { anchor: 'start', size: 11, fill: C.sub });
  const plotX = x0 + 44, plotW = width - 44, slot = plotW / items.length;
  items.forEach((it, i) => {
    const bw = 24, gap = 2, n = it.bars.length;
    const cx = plotX + slot * i + slot / 2, left = cx - (n * bw + (n - 1) * gap) / 2;
    it.bars.forEach((b, j) => {
      const bx = left + j * (bw + gap);
      bar(bx, bw, y(b.m), (b.m / max) * plotH, b.fill);
      const wx = bx + bw / 2, hi = y(b.m + b.s), lo = y(Math.max(0, b.m - b.s));
      out.push(`<line x1="${wx}" x2="${wx}" y1="${hi}" y2="${lo}" stroke="${C.whisker}" stroke-width="1"/>`);
      out.push(`<line x1="${wx - 4}" x2="${wx + 4}" y1="${hi}" y2="${hi}" stroke="${C.whisker}" stroke-width="1"/>`);
      text(wx, hi - 6, b.label, { size: 11, bold: b.bold });
    });
    it.name.split('\n').forEach((line, k) => text(cx, bottom + 18 + k * 14, line, { size: 12, fill: k ? C.sub : C.text }));
  });
  text(x0, H - 32, source, { anchor: 'start', size: 10, fill: C.sub });
}

const conceal = (sc, mode) => ({ ...stat(A, `${sc}|${mode}`, 'audioConcealPct', 2), fill: mode === 'baseline' ? C.base : C.change });
panel({
  x0: 16, width: 350, max: 5, ticks: [0, 1, 2, 3, 4, 5], unit: '오디오 은닉 %',
  title: '① 손실 환경: 오디오 RED가 소리 끊김을 줄였다',
  subtitle: '손실을 메우려고 지어낸 소리의 비율 · 낮을수록 좋음',
  items: [
    { name: 'lossy5\n손실 5%', bars: [conceal('lossy5', 'baseline'), conceal('lossy5', 'tuned')] },
    { name: 'mobile3g\n손실 1% · 700kbps', bars: [conceal('mobile3g', 'baseline'), conceal('mobile3g', 'tuned')] },
  ],
  source: `${RESULT_A} · n ${A['lossy5|baseline'].length} · 평균 ±표준편차`,
});

const rtt = (mode, fill, bold) => ({ ...stat(B, `congested|${mode}`, 'rttMs', 0), fill, bold });
panel({
  x0: 420, width: 364, max: 500, ticks: [0, 100, 200, 300, 400, 500], unit: 'RTT ms',
  title: '② 좁은 대역폭: 지연을 늘린 설정을 찾아 뺐다',
  subtitle: 'congested(400kbps · 큐 300ms) · 낮을수록 좋음',
  items: [
    { name: 'baseline\n기본값', bars: [rtt('baseline', C.base)] },
    { name: 'RED+영상\n우선순위 없음', bars: [rtt('redvideo', C.change)] },
    { name: '우선순위만\n→ 주범, 제거', bars: [rtt('prio', C.change, true)] },
    { name: '전부 켬\n(첫 tuned)', bars: [rtt('tuned', C.change)] },
  ],
  source: `${RESULT_B} · n ${B['congested|baseline'].length} · 평균 ±표준편차`,
});

// 범례(색만으로 구분하지 않도록 이름을 같이 적는다)
const lx = 16, ly = H - 12;
out.push(`<rect x="${lx}" y="${ly - 9}" width="10" height="10" rx="2" fill="${C.base}"/>`);
text(lx + 16, ly, 'baseline(브라우저 기본값)', { anchor: 'start', size: 11, fill: C.sub });
out.push(`<rect x="${lx + 170}" y="${ly - 9}" width="10" height="10" rx="2" fill="${C.change}"/>`);
text(lx + 186, ly, '설정 적용', { anchor: 'start', size: 11, fill: C.sub });

const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" font-family="-apple-system, 'Apple SD Gothic Neo', 'Noto Sans KR', 'Segoe UI', sans-serif">
<rect width="${W}" height="${H}" fill="${C.surface}"/>
${out.join('\n')}
</svg>
`;
const file = path.join(root, 'docs', 'results-chart.svg');
fs.writeFileSync(file, svg);
console.log('saved', file);
