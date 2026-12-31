// Draws a QR code for up to 213 bytes, with the error correction level M, as in ISO 18004.

// For each version: error correction bytes per block, and the data bytes of each block.
const BLOCKS: [correction: number, data: number[]][] = [[0, []], [10, [16]], [16, [28]], [26, [44]], [18, [32, 32]], [24, [43, 43]], [16, [27, 27, 27, 27]], [18, [31, 31, 31, 31]],
  [22, [38, 38, 39, 39]], [22, [36, 36, 36, 37, 37]], [26, [43, 43, 43, 43, 44]]];
const ALIGNED = [[], [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]];
const MASKS: ((x: number, y: number) => number)[] = [(x, y) => (x + y) % 2, (_, y) => y % 2, (x) => x % 3, (x, y) => (x + y) % 3, (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2,
  (x, y) => ((x * y) % 2) + ((x * y) % 3), (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2, (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2];

const EXP: number[] = [], LOG: number[] = [];
for (let i = 0, x = 1; i < 255; i++) { EXP[i] = x; LOG[x] = i; x = (x << 1) ^ (x > 127 ? 0x11d : 0); }
const times = (a: number, b: number) => (a && b ? EXP[(LOG[a] + LOG[b]) % 255] : 0);

function correction(data: number[], count: number) {
  let divisor = [1];
  for (let i = 0; i < count; i++) divisor = [...divisor, 0].map((c, k) => c ^ (k ? times(divisor[k - 1], EXP[i]) : 0));
  const rest = [...data, ...Array<number>(count).fill(0)];
  for (let i = 0; i < data.length; i++) { const by = rest[i]; divisor.forEach((c, k) => { rest[i + k] ^= times(c, by); }); }
  return rest.slice(data.length);
}

function codewords(bytes: number[], version: number) {
  const [count, sizes] = BLOCKS[version];
  const room = sizes.reduce((a, b) => a + b);
  const bits: number[] = [];
  const put = (value: number, width: number) => { for (let i = width - 1; i >= 0; i--) bits.push((value >> i) & 1); };
  put(4, 4);
  put(bytes.length, version < 10 ? 8 : 16);
  for (const b of bytes) put(b, 8);
  put(0, Math.min(4, room * 8 - bits.length));
  while (bits.length % 8) bits.push(0);
  const data: number[] = [];
  for (let i = 0; i < bits.length; i += 8) data.push(parseInt(bits.slice(i, i + 8).join(""), 2));
  for (let pad = 0xec; data.length < room; pad ^= 0xec ^ 0x11) data.push(pad);
  let at = 0;
  const blocks = sizes.map((size) => data.slice(at, at += size));
  const mixed = (all: number[][]) => Array.from({ length: Math.max(...all.map((b) => b.length)) }, (_, i) => all.flatMap((b) => (i < b.length ? [b[i]] : []))).flat();
  return [...mixed(blocks), ...mixed(blocks.map((b) => correction(b, count)))];
}

// Adds the remainder of a division in GF(2), for the format and the version.
function checked(value: number, width: number, divisor: number) {
  let rest = value << width;
  for (let i = 31; i >= width; i--) if ((rest >>> i) & 1) rest ^= divisor << (i - width);
  return (value << width) | rest;
}

function penalty(grid: boolean[][]) {
  const size = grid.length;
  let sum = 0;
  for (const lines of [grid, grid.map((_, x) => grid.map((row) => row[x]))]) {
    for (const line of lines) {
      const text = line.map(Number).join("");
      for (const run of text.matchAll(/0{5,}|1{5,}/g)) sum += run[0].length - 2;
      for (const _ of text.matchAll(/(?=10111010000|00001011101)/g)) sum += 40;
    }
  }
  for (let y = 1; y < size; y++) for (let x = 1; x < size; x++) if (grid[y][x] === grid[y - 1][x] && grid[y][x] === grid[y][x - 1] && grid[y][x] === grid[y - 1][x - 1]) sum += 3;
  const dark = grid.flat().filter(Boolean).length / (size * size);
  return sum + Math.floor(Math.abs(dark - 0.5) * 20) * 10;
}

// Rows of booleans, true is dark.
export function qr(text: string) {
  const bytes = [...new TextEncoder().encode(text)];
  const version = BLOCKS.findIndex(([, data], v) => data.reduce((a, c) => a + c, 0) >= bytes.length + (v < 10 ? 2 : 3));
  if (version < 0) throw new Error("This is too long for a QR code.");
  const size = version * 4 + 17;
  const grid = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
  const fixed = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
  const set = (x: number, y: number, dark: number | boolean) => { if (grid[y]?.[x] !== undefined) { grid[y][x] = Boolean(dark); fixed[y][x] = true; } };

  for (let i = 0; i < size; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
  const ring = (cx: number, cy: number, reach: number, light: number[]) => {
    for (let y = -reach; y <= reach; y++) for (let x = -reach; x <= reach; x++) set(cx + x, cy + y, !light.includes(Math.max(Math.abs(x), Math.abs(y))));
  };
  for (const [x, y] of [[3, 3], [size - 4, 3], [3, size - 4]]) ring(x, y, 4, [2, 4]);
  const aligned = ALIGNED[version], last = aligned.length - 1;
  aligned.forEach((y, i) => aligned.forEach((x, k) => { if (!((i === 0 && k === 0) || (i === 0 && k === last) || (i === last && k === 0))) ring(x, y, 2, [1]); }));
  if (version > 6) {
    const bits = checked(version, 12, 0x1f25);
    for (let i = 0; i < 18; i++) { const a = size - 11 + (i % 3), b = Math.floor(i / 3); set(a, b, (bits >> i) & 1); set(b, a, (bits >> i) & 1); }
  }
  const format = (mask: number) => {
    // The level M is 0.
    const bits = checked(mask, 10, 0x537) ^ 0x5412;
    const bit = (i: number) => (bits >> i) & 1;
    for (let i = 0; i < 6; i++) { set(8, i, bit(i)); set(14 - 9 - i, 8, bit(i + 9)); }
    set(8, 7, bit(6)); set(8, 8, bit(7)); set(7, 8, bit(8));
    for (let i = 0; i < 8; i++) set(size - 1 - i, 8, bit(i));
    for (let i = 8; i < 15; i++) set(8, size - 15 + i, bit(i));
    set(8, size - 8, true);
  };
  format(0);

  const bits = codewords(bytes, version).flatMap((c) => Array.from({ length: 8 }, (_, i) => (c >> (7 - i)) & 1));
  let at = 0, up = true;
  for (let right = size - 1; right > 0; right -= 2, up = !up) {
    if (right === 6) right = 5;
    for (let i = 0; i < size; i++) for (const x of [right, right - 1]) { const y = up ? size - 1 - i : i; if (!fixed[y][x]) grid[y][x] = bits[at++] === 1; }
  }

  const masked = (mask: number) => {
    format(mask);
    return grid.map((row, y) => row.map((dark, x) => (fixed[y][x] ? dark : dark !== (MASKS[mask](x, y) === 0))));
  };
  return MASKS.map((_, mask) => masked(mask)).reduce((best, next) => (penalty(next) < penalty(best) ? next : best));
}

// Always dark on light, because not every camera reads it the other way round.
export function drawQr(text: string, label: string) {
  const rows = qr(text), size = rows.length + 8;
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", `0 0 ${size} ${size}`);
  svg.setAttribute("class", "qr");
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", label);
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", rows.flatMap((row, y) => row.map((dark, x) => (dark ? `M${x + 4} ${y + 4}h1v1h-1z` : ""))).join(""));
  svg.append(path);
  return svg;
}
