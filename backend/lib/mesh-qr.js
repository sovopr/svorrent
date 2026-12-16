// Pure-JS ISO/IEC 18004 QR Code encoder (Byte mode, ECC Level L, Versions 1-14).
// Zero external dependencies; renders crisp monochrome SVG for device pairing.

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
}

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree) {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

export function rsComputeRemainder(data, ecCount) {
  const gen = rsGeneratorPoly(ecCount);
  const rem = new Uint8Array(ecCount);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ rem[0];
    rem.copyWithin(0, 1);
    rem[ecCount - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecCount; j++) {
        rem[j] ^= gfMul(gen[j + 1], factor);
      }
    }
  }
  return rem;
}

// Version specs for Error Correction Level L: [ecPerBlock, [[count, dataCodewords], ...], alignCoords]
const VERSION_SPECS = [
  null,
  { ec: 7, groups: [[1, 19]], align: [] },
  { ec: 10, groups: [[1, 34]], align: [6, 18] },
  { ec: 15, groups: [[1, 55]], align: [6, 22] },
  { ec: 20, groups: [[1, 80]], align: [6, 26] },
  { ec: 26, groups: [[1, 108]], align: [6, 30] },
  { ec: 18, groups: [[2, 68]], align: [6, 34] },
  { ec: 20, groups: [[2, 78]], align: [6, 22, 38] },
  { ec: 24, groups: [[2, 97]], align: [6, 24, 42] },
  { ec: 30, groups: [[2, 116]], align: [6, 26, 46] },
  { ec: 18, groups: [[2, 68], [2, 69]], align: [6, 28, 50] },
  { ec: 20, groups: [[4, 81]], align: [6, 30, 54] },
  { ec: 24, groups: [[2, 92], [2, 93]], align: [6, 32, 58] },
  { ec: 26, groups: [[4, 107]], align: [6, 34, 62] },
  { ec: 30, groups: [[3, 115], [1, 116]], align: [6, 26, 46, 66] },
];

function totalDataCodewords(spec) {
  let sum = 0;
  for (const [count, dc] of spec.groups) sum += count * dc;
  return sum;
}

function chooseVersion(byteLen) {
  for (let v = 1; v < VERSION_SPECS.length; v++) {
    const spec = VERSION_SPECS[v];
    const headerBits = 4 + (v <= 9 ? 8 : 16);
    const capacityBytes = Math.floor((totalDataCodewords(spec) * 8 - headerBits) / 8);
    if (byteLen <= capacityBytes) return v;
  }
  throw new Error(`QR payload too large (${byteLen} bytes, max 458)`);
}

function buildCodewords(bytes, version) {
  const spec = VERSION_SPECS[version];
  const maxData = totalDataCodewords(spec);
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };

  pushBits(0b0100, 4); // Byte mode
  pushBits(bytes.length, version <= 9 ? 8 : 16);
  for (let i = 0; i < bytes.length; i++) pushBits(bytes[i], 8);

  const maxBits = maxData * 8;
  const termLen = Math.min(4, maxBits - bits.length);
  pushBits(0, termLen);
  while (bits.length % 8 !== 0) bits.push(0);

  const dataBytes = new Uint8Array(maxData);
  let idx = 0;
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
    dataBytes[idx++] = b;
  }
  const padBytes = [0xec, 0x11];
  let padIdx = 0;
  while (idx < maxData) {
    dataBytes[idx++] = padBytes[padIdx];
    padIdx ^= 1;
  }

  // Split into blocks and compute Reed-Solomon EC codewords
  const dataBlocks = [];
  const ecBlocks = [];
  let offset = 0;
  for (const [count, dc] of spec.groups) {
    for (let i = 0; i < count; i++) {
      const block = dataBytes.subarray(offset, offset + dc);
      offset += dc;
      dataBlocks.push(block);
      ecBlocks.push(rsComputeRemainder(block, spec.ec));
    }
  }

  const out = [];
  const maxBlockLen = Math.max(...dataBlocks.map((b) => b.length));
  for (let i = 0; i < maxBlockLen; i++) {
    for (const block of dataBlocks) {
      if (i < block.length) out.push(block[i]);
    }
  }
  for (let i = 0; i < spec.ec; i++) {
    for (const ec of ecBlocks) out.push(ec[i]);
  }
  return new Uint8Array(out);
}

function createMatrix(size) {
  return {
    size,
    modules: Array.from({ length: size }, () => new Uint8Array(size)),
    isFunc: Array.from({ length: size }, () => new Uint8Array(size)),
  };
}

function setFunc(m, r, c, dark) {
  if (r < 0 || c < 0 || r >= m.size || c >= m.size) return;
  m.modules[r][c] = dark ? 1 : 0;
  m.isFunc[r][c] = 1;
}

function placeFinder(m, top, left) {
  for (let dr = -1; dr <= 7; dr++) {
    for (let dc = -1; dc <= 7; dc++) {
      const r = top + dr;
      const c = left + dc;
      if (r < 0 || c < 0 || r >= m.size || c >= m.size) continue;
      const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
      const dark = inOuter && (
        dr === 0 || dr === 6 || dc === 0 || dc === 6 ||
        (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4)
      );
      setFunc(m, r, c, dark);
    }
  }
}

function placeAlignment(m, centerR, centerC) {
  for (let dr = -2; dr <= 2; dr++) {
    for (let dc = -2; dc <= 2; dc++) {
      const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
      setFunc(m, centerR + dr, centerC + dc, dark);
    }
  }
}

function computeFormatBits(mask) {
  // EC Level L = 01
  const data = (0b01 << 3) | (mask & 7);
  let rem = data << 10;
  for (let i = 4; i >= 0; i--) {
    if (rem & (1 << (i + 10))) rem ^= 0x537 << i;
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function computeVersionBits(version) {
  let rem = version << 12;
  for (let i = 5; i >= 0; i--) {
    if (rem & (1 << (i + 12))) rem ^= 0x1f25 << i;
  }
  return (version << 12) | rem;
}

function drawFormatBits(m, mask) {
  const bits = computeFormatBits(mask);
  const s = m.size;
  for (let i = 0; i <= 5; i++) setFunc(m, 8, i, ((bits >>> (14 - i)) & 1) === 1);
  setFunc(m, 8, 7, ((bits >>> 8) & 1) === 1);
  setFunc(m, 8, 8, ((bits >>> 7) & 1) === 1);
  setFunc(m, 7, 8, ((bits >>> 6) & 1) === 1);
  for (let i = 0; i <= 5; i++) setFunc(m, 5 - i, 8, ((bits >>> (5 - i)) & 1) === 1);

  for (let i = 0; i <= 7; i++) setFunc(m, 8, s - 1 - i, ((bits >>> i) & 1) === 1);
  for (let i = 0; i <= 6; i++) setFunc(m, s - 7 + i, 8, ((bits >>> (14 - i)) & 1) === 1);
  setFunc(m, s - 8, 8, true); // Dark module
}

function drawVersionBits(m, version) {
  if (version < 7) return;
  const bits = computeVersionBits(version);
  const s = m.size;
  for (let i = 0; i < 18; i++) {
    const dark = ((bits >>> i) & 1) === 1;
    const a = Math.floor(i / 3);
    const b = s - 11 + (i % 3);
    setFunc(m, a, b, dark);
    setFunc(m, b, a, dark);
  }
}

function setupFunctionPatterns(m, version) {
  const s = m.size;
  placeFinder(m, 0, 0);
  placeFinder(m, 0, s - 7);
  placeFinder(m, s - 7, 0);

  // Timing patterns
  for (let i = 8; i < s - 8; i++) {
    setFunc(m, 6, i, i % 2 === 0);
    setFunc(m, i, 6, i % 2 === 0);
  }

  // Alignment patterns
  const coords = VERSION_SPECS[version].align;
  for (let i = 0; i < coords.length; i++) {
    for (let j = 0; j < coords.length; j++) {
      const r = coords[i];
      const c = coords[j];
      const nearFinder =
        (r < 9 && c < 9) ||
        (r < 9 && c >= s - 8) ||
        (r >= s - 8 && c < 9);
      if (!nearFinder) placeAlignment(m, r, c);
    }
  }

  // Reserve format & version areas
  drawFormatBits(m, 0);
  drawVersionBits(m, version);
}

function placeDataBits(m, codewords) {
  const s = m.size;
  let bitIdx = 0;
  const totalBits = codewords.length * 8;
  let upward = true;

  for (let right = s - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < s; vert++) {
      const r = upward ? s - 1 - vert : vert;
      for (let j = 0; j < 2; j++) {
        const c = right - j;
        if (m.isFunc[r][c]) continue;
        let dark = 0;
        if (bitIdx < totalBits) {
          dark = (codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1;
          bitIdx++;
        }
        m.modules[r][c] = dark;
      }
    }
    upward = !upward;
  }
}

function maskCondition(mask, r, c) {
  switch (mask) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    default: return false;
  }
}

function applyMask(m, mask) {
  const s = m.size;
  for (let r = 0; r < s; r++) {
    for (let c = 0; c < s; c++) {
      if (!m.isFunc[r][c] && maskCondition(mask, r, c)) {
        m.modules[r][c] ^= 1;
      }
    }
  }
}

function penaltyScore(m) {
  const s = m.size;
  let penalty = 0;

  // Rule 1: runs of 5+ same-color modules
  for (let r = 0; r < s; r++) {
    let runColor = m.modules[r][0];
    let runLen = 1;
    for (let c = 1; c < s; c++) {
      if (m.modules[r][c] === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = m.modules[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }
  for (let c = 0; c < s; c++) {
    let runColor = m.modules[0][c];
    let runLen = 1;
    for (let r = 1; r < s; r++) {
      if (m.modules[r][c] === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = m.modules[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }

  // Rule 2: 2x2 blocks
  for (let r = 0; r < s - 1; r++) {
    for (let c = 0; c < s - 1; c++) {
      const v = m.modules[r][c];
      if (v === m.modules[r][c + 1] && v === m.modules[r + 1][c] && v === m.modules[r + 1][c + 1]) {
        penalty += 3;
      }
    }
  }

  // Rule 4: dark/light balance
  let darkCount = 0;
  for (let r = 0; r < s; r++) {
    for (let c = 0; c < s; c++) darkCount += m.modules[r][c];
  }
  const ratioDiff = Math.abs((darkCount * 100) / (s * s) - 50);
  penalty += Math.floor(ratioDiff / 5) * 10;
  return penalty;
}

export function encodeQrMatrix(text) {
  const bytes = Buffer.from(String(text || ''), 'utf8');
  const version = chooseVersion(bytes.length);
  const size = 17 + version * 4;
  const codewords = buildCodewords(bytes, version);

  const m = createMatrix(size);
  setupFunctionPatterns(m, version);
  placeDataBits(m, codewords);

  let bestMask = 0;
  let bestPenalty = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    applyMask(m, mask);
    drawFormatBits(m, mask);
    const p = penaltyScore(m);
    if (p < bestPenalty) {
      bestPenalty = p;
      bestMask = mask;
    }
    applyMask(m, mask); // undo
  }

  applyMask(m, bestMask);
  drawFormatBits(m, bestMask);

  return {
    version,
    size,
    mask: bestMask,
    modules: m.modules.map((row) => Array.from(row)),
  };
}

export function renderQrSvg(text, { quietZone = 4, darkColor = '#0a0a0c', lightColor = '#f4f4f6' } = {}) {
  const qr = encodeQrMatrix(text);
  const total = qr.size + quietZone * 2;
  const parts = [];
  for (let r = 0; r < qr.size; r++) {
    for (let c = 0; c < qr.size; c++) {
      if (qr.modules[r][c]) {
        parts.push(`M${c + quietZone},${r + quietZone}h1v1h-1z`);
      }
    }
  }
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges" role="img" aria-label="Device pairing QR code">` +
    `<rect width="${total}" height="${total}" fill="${lightColor}"/>` +
    `<path d="${parts.join('')}" fill="${darkColor}"/>` +
    `</svg>`;
  return { ...qr, svg };
}
