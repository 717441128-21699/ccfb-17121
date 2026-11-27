/** Node 环境下给合成器测试用的 OffscreenCanvas / 2D context 最小桩 */
export class FakePath {
  calls: unknown[] = [];
  arc(...args: number[]) {
    this.calls.push(['arc', ...args]);
  }
  ellipse(...args: number[]) {
    this.calls.push(['ellipse', ...args]);
  }
  moveTo(...args: number[]) {
    this.calls.push(['moveTo', ...args]);
  }
  lineTo(...args: number[]) {
    this.calls.push(['lineTo', ...args]);
  }
  closePath() {
    this.calls.push(['closePath']);
  }
}

export class Fake2DContext {
  fillStyle = '';
  strokeStyle = '';
  lineWidth = 1;
  globalAlpha = 1;
  globalCompositeOperation = 'source-over';
  font = '';
  textBaseline = '';
  path = new FakePath();
  fillRects: unknown[] = [];
  strokes: unknown[] = [];
  texts: unknown[] = [];
  saveCount = 0;

  fillRect(...args: number[]) {
    this.fillRects.push(args);
  }
  strokeRect(...args: number[]) {
    this.strokes.push(['rect', ...args]);
  }
  clearRect() {}
  beginPath() {
    this.path = new FakePath();
  }
  arc(...args: number[]) {
    this.path.arc(...args);
  }
  ellipse(...args: number[]) {
    this.path.ellipse(...args);
  }
  moveTo(...args: number[]) {
    this.path.moveTo(...args);
  }
  lineTo(...args: number[]) {
    this.path.lineTo(...args);
  }
  closePath() {
    this.path.closePath();
  }
  fill() {
    this.fillRects.push(['path', ...this.path.calls]);
  }
  stroke() {
    this.strokes.push(['path', ...this.path.calls]);
  }
  fillText(text: string, x: number, y: number) {
    this.texts.push([text, x, y]);
  }
  measureText(text: string) {
    return { width: text.length * 20 };
  }
  save() {
    this.saveCount++;
  }
  restore() {
    this.saveCount--;
  }
  translate() {}
  rotate() {}
  scale() {}
  drawImage() {}
}

export class FakeOffscreenCanvas {
  width: number;
  height: number;
  ctx: Fake2DContext;
  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
    this.ctx = new Fake2DContext();
  }
  getContext(_type?: string): Fake2DContext {
    return this.ctx;
  }
}

/** Node 18+ 自带 ImageData;老环境兜底 */
export function installDomStubs() {
  (globalThis as Record<string, unknown>).OffscreenCanvas = FakeOffscreenCanvas;
  if (typeof (globalThis as Record<string, unknown>).ImageData === 'undefined') {
    class FakeImageData {
      data: Uint8ClampedArray;
      width: number;
      height: number;
      constructor(data: Uint8ClampedArray, width: number) {
        this.data = data;
        this.width = width;
        this.height = data.length / 4 / width;
      }
    }
    (globalThis as Record<string, unknown>).ImageData = FakeImageData;
  }
}
