const versions = [
  { version: 8, data: 194, blocks: 2, parity: 24, centers: [6, 24, 42] },
  { version: 10, data: 274, blocks: 4, parity: 18, centers: [6, 28, 50] },
  { version: 15, data: 523, blocks: 6, parity: 22, centers: [6, 26, 48, 70] },
  { version: 25, data: 1276, blocks: 12, parity: 26, centers: [6, 32, 58, 84, 110] },
];

function multiply(a: number, b: number) {
  let product = 0;
  while (b) {
    if (b & 1) product ^= a;
    a = (a << 1) ^ (a & 128 ? 0x11d : 0);
    b >>>= 1;
  }
  return product;
}

function parityBytes(data: number[], length: number) {
  let generator = [1];
  for (let i = 0, root = 1; i < length; i++, root = multiply(root, 2)) {
    generator = [...generator, 0].map((value, j) => value ^ (j ? multiply(generator[j - 1]!, root) : 0));
  }
  const remainder = [...data, ...new Array<number>(length).fill(0)];
  for (let i = 0; i < data.length; i++) {
    const factor = remainder[i]!;
    if (factor) for (let j = 1; j <= length; j++) remainder[i + j] = remainder[i + j]! ^ multiply(generator[j]!, factor);
  }
  return remainder.slice(data.length);
}

function bch(value: number, shift: number, polynomial: number) {
  let remainder = value << shift;
  const degree = 31 - Math.clz32(polynomial);
  while (remainder && 31 - Math.clz32(remainder) >= degree) {
    remainder ^= polynomial << (31 - Math.clz32(remainder) - degree);
  }
  return (value << shift) | remainder;
}

function codewords(bytes: Uint8Array, config: typeof versions[number]) {
  const bits: number[] = [];
  const push = (value: number, length: number) => {
    for (let i = length - 1; i >= 0; i--) bits.push((value >>> i) & 1);
  };
  push(4, 4);
  push(bytes.length, config.version < 10 ? 8 : 16);
  bytes.forEach(byte => push(byte, 8));
  push(0, Math.min(4, config.data * 8 - bits.length));
  push(0, (8 - bits.length % 8) % 8);
  const data: number[] = [];
  for (let i = 0; i < bits.length; i += 8) data.push(bits.slice(i, i + 8).reduce((value, bit) => (value << 1) | bit, 0));
  for (let pad = 0; data.length < config.data; pad++) data.push(pad % 2 ? 0x11 : 0xec);

  const short = Math.floor(config.data / config.blocks);
  const shortBlocks = config.blocks - config.data % config.blocks;
  const blocks: number[][] = [], parity: number[][] = [];
  for (let i = 0, offset = 0; i < config.blocks; i++) {
    const block = data.slice(offset, offset + short + (i >= shortBlocks ? 1 : 0));
    offset += block.length;
    blocks.push(block);
    parity.push(parityBytes(block, config.parity));
  }
  const interleave = (rows: number[][], columns: number) => Array.from({ length: columns }, (_, col) =>
    rows.flatMap(row => row[col] === undefined ? [] : [row[col]!])).flat();
  return [...interleave(blocks, short + 1), ...interleave(parity, config.parity)];
}

export function qrSvgPath(value: string) {
  const bytes = new TextEncoder().encode(value);
  const config = versions.find(config => bytes.length <= config.data - (config.version < 10 ? 2 : 3));
  if (!config) return null;
  const size = config.version * 4 + 17;
  const modules = Array.from({ length: size }, () => new Int8Array(size).fill(-1));
  const set = (x: number, y: number, dark: boolean) => {
    if (x >= 0 && x < size && y >= 0 && y < size) modules[y]![x] = dark ? 1 : 0;
  };
  for (const [x, y] of [[3, 3], [size - 4, 3], [3, size - 4]] as const) {
    for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) {
      const ring = Math.max(Math.abs(dx), Math.abs(dy));
      set(x + dx, y + dy, ring !== 2 && ring !== 4);
    }
  }
  const lastCenter = size - 7;
  for (const y of config.centers) for (const x of config.centers) {
    if ((x === 6 && (y === 6 || y === lastCenter)) || (x === lastCenter && y === 6)) continue;
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
      set(x + dx, y + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
    }
  }
  for (let i = 8; i < size - 8; i++) {
    if (modules[6]![i] === -1) set(i, 6, i % 2 === 0);
    if (modules[i]![6] === -1) set(6, i, i % 2 === 0);
  }
  const versionBits = bch(config.version, 12, 0x1f25);
  for (let i = 0; i < 18; i++) {
    const a = size - 11 + i % 3, b = Math.floor(i / 3);
    set(a, b, !!(versionBits & (1 << i)));
    set(b, a, !!(versionBits & (1 << i)));
  }
  const format = bch(8, 10, 0x537) ^ 0x5412;
  const bit = (i: number) => !!(format & (1 << i));
  for (let i = 0; i < 6; i++) set(8, i, bit(i));
  set(8, 7, bit(6)); set(8, 8, bit(7)); set(7, 8, bit(8));
  for (let i = 9; i < 15; i++) set(14 - i, 8, bit(i));
  for (let i = 0; i < 8; i++) set(size - 1 - i, 8, bit(i));
  for (let i = 8; i < 15; i++) set(8, size - 15 + i, bit(i));
  set(8, size - 8, true);

  const words = codewords(bytes, config);
  for (let right = size - 1, offset = 0, up = true; right >= 1; right -= 2, up = !up) {
    if (right === 6) right--;
    for (let i = 0; i < size; i++) {
      const y = up ? size - 1 - i : i;
      for (let x = right; x >= right - 1; x--) {
        if (modules[y]![x] !== -1) continue;
        const dark = ((words[offset >>> 3] ?? 0) >>> (7 - (offset & 7))) & 1;
        offset++;
        set(x, y, Boolean(dark ^ ((x + y) % 2 === 0 ? 1 : 0)));
      }
    }
  }
  const path: string[] = [];
  modules.forEach((row, y) => row.forEach((dark, x) => { if (dark) path.push(`M${x + 4},${y + 4}h1v1h-1z`); }));
  return { path: path.join(''), size: size + 8 };
}
