// 手绘风素材工具：水彩晕染 + 铅笔/钢笔抖动线条
import rough from 'roughjs';
const gen = rough.generator();
let seedCounter = 7;

export const INK = '#2f2a26';

export function filters(id = 'f') {
  return `
  <defs>
    <filter id="wash" x="-20%" y="-20%" width="140%" height="140%">
      <feTurbulence type="fractalNoise" baseFrequency="0.035" numOctaves="3" seed="3" result="n"/>
      <feDisplacementMap in="SourceGraphic" in2="n" scale="9" xChannelSelector="R" yChannelSelector="G" result="d"/>
      <feGaussianBlur in="d" stdDeviation="0.6" result="b"/>
      <feTurbulence type="fractalNoise" baseFrequency="0.9" numOctaves="2" seed="8" result="grain"/>
      <feColorMatrix in="grain" type="matrix" values="0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 -0.9 1.15" result="ga"/>
      <feComposite in="b" in2="ga" operator="in" result="g"/>
      <feMorphology in="g" operator="erode" radius="1" result="inner"/>
      <feComposite in="g" in2="inner" operator="out" result="edge"/>
      <feColorMatrix in="edge" type="matrix" values="0.8 0 0 0 0  0 0.8 0 0 0  0 0 0.8 0 0  0 0 0 0.35 0" result="edgeDark"/>
      <feMerge><feMergeNode in="g"/><feMergeNode in="edgeDark"/></feMerge>
    </filter>
    <filter id="cloud" x="-30%" y="-30%" width="160%" height="160%">
      <feTurbulence type="fractalNoise" baseFrequency="0.012 0.03" numOctaves="4" seed="11" result="n"/>
      <feDisplacementMap in="SourceGraphic" in2="n" scale="60" xChannelSelector="R" yChannelSelector="G" result="d"/>
      <feTurbulence type="fractalNoise" baseFrequency="0.06 0.5" numOctaves="2" seed="4" result="brush"/>
      <feColorMatrix in="brush" type="matrix" values="0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 -1.4 1.5" result="ba"/>
      <feComposite in="d" in2="ba" operator="in" result="c"/>
      <feGaussianBlur in="c" stdDeviation="1.2"/>
    </filter>
    <filter id="pencil" x="-10%" y="-10%" width="120%" height="120%">
      <feTurbulence type="fractalNoise" baseFrequency="0.6" numOctaves="1" seed="2" result="n"/>
      <feDisplacementMap in="SourceGraphic" in2="n" scale="1.6" xChannelSelector="R" yChannelSelector="G"/>
    </filter>
  </defs>`;
}

const pathsToSvg = (drawable, extra = '') =>
  gen
    .toPaths(drawable)
    .map(
      (p) =>
        `<path d="${p.d}" stroke="${p.stroke}" stroke-width="${p.strokeWidth}" fill="${p.fill || 'none'}" stroke-linecap="round" stroke-linejoin="round" ${extra}/>`,
    )
    .join('');

/** 钢笔线：roughjs 抖动描边 */
export function ink(d, o = {}) {
  const dr = gen.path(d, {
    stroke: o.color || INK,
    strokeWidth: o.w ?? 2.2,
    roughness: o.rough ?? 0.9,
    bowing: o.bow ?? 0.8,
    disableMultiStroke: !o.multi,
    seed: o.seed ?? seedCounter++,
    preserveVertices: false,
  });
  return `<g filter="url(#pencil)" opacity="${o.opacity ?? 0.92}">${pathsToSvg(dr)}</g>`;
}

/** 水彩块面 */
export function wash(d, color, o = {}) {
  return `<path d="${d}" fill="${color}" opacity="${o.opacity ?? 0.85}" filter="url(#wash)" ${o.transform ? `transform="${o.transform}"` : ''}/>`;
}

export function ellipseD(cx, cy, rx, ry) {
  return `M${cx - rx},${cy} a${rx},${ry} 0 1,0 ${rx * 2},0 a${rx},${ry} 0 1,0 ${-rx * 2},0`;
}

export function svg(w, h, body) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">${filters()}${body}</svg>`;
}
