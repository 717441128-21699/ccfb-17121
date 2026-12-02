/** 极简 DOM 构建辅助。 */
export type ElChild = Node | string | number | boolean | null | undefined | false;

export type ElProps = {
  class?: string;
  style?: string | Partial<CSSStyleDeclaration>;
  html?: string;
  dataset?: Record<string, string>;
  [key: string]: unknown;
};

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: ElProps = {},
  children: ElChild | ElChild[] = [],
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null) continue;
    if (k === 'class') {
      node.className = String(v);
    } else if (k === 'style') {
      if (typeof v === 'string') node.setAttribute('style', v);
      else Object.assign(node.style, v);
    } else if (k === 'html') {
      node.innerHTML = String(v);
    } else if (k === 'dataset') {
      Object.assign(node.dataset, v as Record<string, string>);
    } else if (k.startsWith('on') && typeof v === 'function') {
      node.addEventListener(k.slice(2).toLowerCase(), v as EventListener);
    } else if (k.includes('-')) {
      node.setAttribute(k, String(v));
    } else {
      // 普通反射属性（value/checked/disabled/selected/type/...）
      try {
        (node as unknown as Record<string, unknown>)[k] = v;
      } catch {
        node.setAttribute(k, String(v));
      }
    }
  }
  const list = Array.isArray(children) ? children : [children];
  for (const c of list) {
    if (c === null || c === undefined || c === false) continue;
    node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return node;
}

export function clear(node: HTMLElement): void {
  node.replaceChildren();
}

export function fmtMs(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${Math.round(ms)}ms`;
}

export function fmtHz(f: number): string {
  return f >= 1000 ? `${(f / 1000).toFixed(3)}k` : f.toFixed(1);
}

export function directionLabel(d: string): { text: string; cls: string; arrow: string } {
  if (d === 'down') return { text: '下滑（虎音式）', cls: 'dir-down', arrow: '↘' };
  if (d === 'up') return { text: '上翘（奉锣式）', cls: 'dir-up', arrow: '↗' };
  return { text: '不明显', cls: 'dir-flat', arrow: '→' };
}
