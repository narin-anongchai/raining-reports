/**
 * Minimal, zero-dependency ISO/IEC 18004 QR Code generator (Byte mode, EC Level M, Versions 1-10).
 * Supports UTF-8 URLs up to 213 bytes with full Reed-Solomon ECC, alignment patterns,
 * format/version info, and optimal 8-mask selection.
 */
(function (global) {
  "use strict";

  // Version 1..10 specs for Error Correction Level M:
  // [totalCodewords, ecCodewordsPerBlock, numBlocksGroup1, dataCodewordsGroup1, numBlocksGroup2, dataCodewordsGroup2]
  const VERSION_SPECS_M = [
    null,
    [26, 10, 1, 16, 0, 0],     // V1  (21x21)  max 14 bytes
    [44, 16, 1, 28, 0, 0],     // V2  (25x25)  max 26 bytes
    [70, 26, 1, 44, 0, 0],     // V3  (29x29)  max 42 bytes
    [100, 18, 2, 32, 0, 0],    // V4  (33x33)  max 62 bytes
    [134, 24, 2, 43, 0, 0],    // V5  (37x37)  max 84 bytes
    [172, 16, 4, 27, 0, 0],    // V6  (41x41)  max 106 bytes
    [196, 18, 4, 31, 0, 0],    // V7  (45x45)  max 122 bytes
    [242, 22, 2, 38, 2, 39],   // V8  (49x49)  max 152 bytes
    [292, 22, 3, 36, 2, 37],   // V9  (53x53)  max 180 bytes
    [346, 26, 4, 43, 1, 44],   // V10 (57x57)  max 213 bytes
  ];

  const ALIGNMENT_PATTERNS = [
    null,
    [],
    [6, 18],
    [6, 22],
    [6, 26],
    [6, 30],
    [6, 34],
    [6, 22, 38],
    [6, 24, 42],
    [6, 26, 46],
    [6, 28, 50],
  ];

  // Precomputed GF(256) log/exp tables with primitive polynomial 0x11d
  const GF_EXP = new Uint8Array(512);
  const GF_LOG = new Uint8Array(256);
  (function initGF() {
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
  })();

  function gfMul(a, b) {
    if (a === 0 || b === 0) return 0;
    return GF_EXP[GF_LOG[a] + GF_LOG[b]];
  }

  function rsGeneratorPoly(degree) {
    let poly = [1];
    for (let i = 0; i < degree; i++) {
      const next = new Array(poly.length + 1).fill(0);
      const factor = GF_EXP[i];
      for (let j = 0; j < poly.length; j++) {
        next[j] ^= poly[j];
        next[j + 1] ^= gfMul(poly[j], factor);
      }
      poly = next;
    }
    return poly;
  }

  function rsComputeRemainder(data, ecLen) {
    const gen = rsGeneratorPoly(ecLen);
    const rem = new Uint8Array(ecLen);
    for (let i = 0; i < data.length; i++) {
      const factor = data[i] ^ rem[0];
      for (let j = 0; j < ecLen - 1; j++) {
        rem[j] = rem[j + 1];
      }
      rem[ecLen - 1] = 0;
      if (factor !== 0) {
        for (let j = 0; j < ecLen; j++) {
          rem[j] ^= gfMul(gen[j + 1], factor);
        }
      }
    }
    return rem;
  }

  function utf8Bytes(str) {
    if (typeof TextEncoder !== "undefined") {
      return Array.from(new TextEncoder().encode(str));
    }
    const out = [];
    for (let i = 0; i < str.length; i++) {
      let c = str.charCodeAt(i);
      if (c < 0x80) out.push(c);
      else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
      else out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
    }
    return out;
  }

  function chooseVersion(byteLen) {
    for (let v = 1; v < VERSION_SPECS_M.length; v++) {
      const spec = VERSION_SPECS_M[v];
      const totalDataBytes = spec[2] * spec[3] + spec[4] * spec[5];
      const charCountBits = v <= 9 ? 8 : 16;
      const neededBits = 4 + charCountBits + byteLen * 8;
      if (neededBits <= totalDataBytes * 8) return v;
    }
    throw new Error("URL too long for QR Version 1-10");
  }

  function buildDataCodewords(bytes, version) {
    const spec = VERSION_SPECS_M[version];
    const totalDataBytes = spec[2] * spec[3] + spec[4] * spec[5];
    const capacityBits = totalDataBytes * 8;
    const bits = [];

    const pushBits = (val, len) => {
      for (let i = len - 1; i >= 0; i--) {
        bits.push((val >>> i) & 1);
      }
    };

    // Byte mode indicator (0100)
    pushBits(0b0100, 4);
    // Character count indicator
    pushBits(bytes.length, version <= 9 ? 8 : 16);
    // Payload bytes
    for (let i = 0; i < bytes.length; i++) {
      pushBits(bytes[i], 8);
    }
    // Terminator (up to 4 zeros)
    const termLen = Math.min(4, capacityBits - bits.length);
    for (let i = 0; i < termLen; i++) bits.push(0);
    // Pad to byte boundary
    while (bits.length % 8 !== 0) bits.push(0);

    const codewords = [];
    for (let i = 0; i < bits.length; i += 8) {
      let b = 0;
      for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
      codewords.push(b);
    }

    // Pad bytes 0xEC, 0x11 alternating
    let padToggle = true;
    while (codewords.length < totalDataBytes) {
      codewords.push(padToggle ? 0xec : 0x11);
      padToggle = !padToggle;
    }
    return codewords;
  }

  function interleaveCodewords(dataCodewords, version) {
    const [, ecLen, b1, d1, b2, d2] = VERSION_SPECS_M[version];
    const blocks = [];
    const ecBlocks = [];
    let offset = 0;

    for (let i = 0; i < b1; i++) {
      const slice = dataCodewords.slice(offset, offset + d1);
      offset += d1;
      blocks.push(slice);
      ecBlocks.push(rsComputeRemainder(slice, ecLen));
    }
    for (let i = 0; i < b2; i++) {
      const slice = dataCodewords.slice(offset, offset + d2);
      offset += d2;
      blocks.push(slice);
      ecBlocks.push(rsComputeRemainder(slice, ecLen));
    }

    const result = [];
    const maxDataLen = Math.max(d1, d2);
    for (let i = 0; i < maxDataLen; i++) {
      for (let b = 0; b < blocks.length; b++) {
        if (i < blocks[b].length) result.push(blocks[b][i]);
      }
    }
    for (let i = 0; i < ecLen; i++) {
      for (let b = 0; b < ecBlocks.length; b++) {
        result.push(ecBlocks[b][i]);
      }
    }
    return result;
  }

  function computeFormatBits(mask) {
    // EC Level M = 00
    const data = (0b00 << 3) | mask;
    let rem = data;
    for (let i = 0; i < 10; i++) {
      rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    }
    return ((data << 10) | rem) ^ 0x5412;
  }

  function computeVersionBits(version) {
    let rem = version;
    for (let i = 0; i < 12; i++) {
      rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    }
    return (version << 12) | rem;
  }

  function buildBaseMatrix(version) {
    const size = version * 4 + 17;
    const modules = Array.from({ length: size }, () => new Uint8Array(size));
    const isFunction = Array.from({ length: size }, () => new Uint8Array(size));

    const setFunc = (r, c, dark) => {
      if (r < 0 || c < 0 || r >= size || c >= size) return;
      modules[r][c] = dark ? 1 : 0;
      isFunction[r][c] = 1;
    };

    // Finder patterns + separators
    const drawFinder = (cr, cc) => {
      for (let dr = -4; dr <= 4; dr++) {
        for (let dc = -4; dc <= 4; dc++) {
          const dist = Math.max(Math.abs(dr), Math.abs(dc));
          const dark = dist !== 2 && dist !== 4;
          setFunc(cr + dr, cc + dc, dark);
        }
      }
    };
    drawFinder(3, 3);
    drawFinder(3, size - 4);
    drawFinder(size - 4, 3);

    // Timing patterns
    for (let i = 0; i < size; i++) {
      if (!isFunction[6][i]) setFunc(6, i, i % 2 === 0);
      if (!isFunction[i][6]) setFunc(i, 6, i % 2 === 0);
    }

    // Alignment patterns
    const centers = ALIGNMENT_PATTERNS[version];
    for (let i = 0; i < centers.length; i++) {
      for (let j = 0; j < centers.length; j++) {
        const r = centers[i];
        const c = centers[j];
        // Skip overlaps with the 3 finder patterns
        if ((i === 0 && j === 0) || (i === 0 && j === centers.length - 1) || (i === centers.length - 1 && j === 0)) {
          continue;
        }
        for (let dr = -2; dr <= 2; dr++) {
          for (let dc = -2; dc <= 2; dc++) {
            const dist = Math.max(Math.abs(dr), Math.abs(dc));
            setFunc(r + dr, c + dc, dist !== 1);
          }
        }
      }
    }

    // Reserve format info areas + dark module
    for (let i = 0; i <= 5; i++) setFunc(8, i, false);
    setFunc(8, 7, false);
    setFunc(8, 8, false);
    setFunc(7, 8, false);
    for (let i = 9; i < 15; i++) setFunc(14 - i, 8, false);
    for (let i = 0; i < 8; i++) setFunc(8, size - 1 - i, false);
    for (let i = 8; i < 15; i++) setFunc(size - 15 + i, 8, false);
    setFunc(size - 8, 8, true); // Dark module

    // Version info for Version >= 7
    if (version >= 7) {
      const vbits = computeVersionBits(version);
      for (let i = 0; i < 18; i++) {
        const bit = ((vbits >>> i) & 1) !== 0;
        const a = size - 11 + (i % 3);
        const b = Math.floor(i / 3);
        setFunc(a, b, bit);
        setFunc(b, a, bit);
      }
    }

    return { size, modules, isFunction };
  }

  function placeDataBits(base, allCodewords) {
    const { size, modules, isFunction } = base;
    let bitIndex = 0;
    const totalBits = allCodewords.length * 8;

    for (let right = size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5; // Skip vertical timing column
      const upward = ((right + 1) & 2) === 0;
      for (let vert = 0; vert < size; vert++) {
        const r = upward ? size - 1 - vert : vert;
        for (let j = 0; j < 2; j++) {
          const c = right - j;
          if (!isFunction[r][c]) {
            let dark = 0;
            if (bitIndex < totalBits) {
              dark = (allCodewords[bitIndex >>> 3] >>> (7 - (bitIndex & 7))) & 1;
              bitIndex++;
            }
            modules[r][c] = dark;
          }
        }
      }
    }
  }

  function drawFormatInfo(modules, size, mask) {
    const bits = computeFormatBits(mask);
    // First copy (around top-left: bit 0 at (0,8) down to (8,8), then left to bit 14 at (8,0))
    for (let i = 0; i <= 5; i++) modules[i][8] = (bits >>> i) & 1;
    modules[7][8] = (bits >>> 6) & 1;
    modules[8][8] = (bits >>> 7) & 1;
    modules[8][7] = (bits >>> 8) & 1;
    for (let i = 9; i < 15; i++) modules[8][14 - i] = (bits >>> i) & 1;

    // Second copy (top-right bit 0 at (8,size-1) to bit 7, bottom-left bit 8 to bit 14 at (size-1,8))
    for (let i = 0; i < 8; i++) modules[8][size - 1 - i] = (bits >>> i) & 1;
    for (let i = 8; i < 15; i++) modules[size - 15 + i][8] = (bits >>> i) & 1;
    modules[size - 8][8] = 1;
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

  function evaluatePenalty(modules, size) {
    let penalty = 0;
    // Rule 1: adjacent modules in row/col with same color
    for (let r = 0; r < size; r++) {
      let runColor = modules[r][0];
      let runLen = 1;
      for (let c = 1; c < size; c++) {
        if (modules[r][c] === runColor) {
          runLen++;
          if (runLen === 5) penalty += 3;
          else if (runLen > 5) penalty += 1;
        } else {
          runColor = modules[r][c];
          runLen = 1;
        }
      }
    }
    for (let c = 0; c < size; c++) {
      let runColor = modules[0][c];
      let runLen = 1;
      for (let r = 1; r < size; r++) {
        if (modules[r][c] === runColor) {
          runLen++;
          if (runLen === 5) penalty += 3;
          else if (runLen > 5) penalty += 1;
        } else {
          runColor = modules[r][c];
          runLen = 1;
        }
      }
    }
    // Rule 2: 2x2 blocks of same color
    for (let r = 0; r < size - 1; r++) {
      for (let c = 0; c < size - 1; c++) {
        const v = modules[r][c];
        if (v === modules[r][c + 1] && v === modules[r + 1][c] && v === modules[r + 1][c + 1]) {
          penalty += 3;
        }
      }
    }
    // Rule 4: balance of dark modules
    let darkCount = 0;
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) darkCount += modules[r][c];
    }
    const total = size * size;
    const k = Math.ceil(Math.abs(darkCount * 20 - total * 10) / total) - 1;
    if (k > 0) penalty += k * 10;
    return penalty;
  }

  function encode(text) {
    const bytes = utf8Bytes(String(text || ""));
    const version = chooseVersion(bytes.length);
    const dataCw = buildDataCodewords(bytes, version);
    const fullCw = interleaveCodewords(dataCw, version);

    const base = buildBaseMatrix(version);
    placeDataBits(base, fullCw);

    let bestMask = 0;
    let bestPenalty = Infinity;
    let bestModules = null;

    for (let mask = 0; mask < 8; mask++) {
      const candidate = base.modules.map((row) => Uint8Array.from(row));
      for (let r = 0; r < base.size; r++) {
        for (let c = 0; c < base.size; c++) {
          if (!base.isFunction[r][c] && maskCondition(mask, r, c)) {
            candidate[r][c] ^= 1;
          }
        }
      }
      drawFormatInfo(candidate, base.size, mask);
      const score = evaluatePenalty(candidate, base.size);
      if (score < bestPenalty) {
        bestPenalty = score;
        bestMask = mask;
        bestModules = candidate;
      }
    }

    return { size: base.size, version, mask: bestMask, modules: bestModules };
  }

  function toSvgString(text, quietZone = 2, fg = "#0f172a", bg = "#ffffff") {
    const qr = encode(text);
    const total = qr.size + quietZone * 2;
    let path = "";
    for (let r = 0; r < qr.size; r++) {
      for (let c = 0; c < qr.size; c++) {
        if (qr.modules[r][c]) {
          path += `M${c + quietZone},${r + quietZone}h1v1h-1z`;
        }
      }
    }
    return (
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges">` +
      `<rect width="${total}" height="${total}" fill="${bg}"/>` +
      `<path d="${path}" fill="${fg}"/>` +
      `</svg>`
    );
  }

  function toSvgDataUrl(text, quietZone = 2, fg = "#0f172a", bg = "#ffffff") {
    return "data:image/svg+xml;charset=utf-8," + encodeURIComponent(toSvgString(text, quietZone, fg, bg));
  }

  function drawToCanvas(ctx, text, x, y, drawSize, quietZone = 2, fg = "#0f172a", bg = "#ffffff") {
    const qr = encode(text);
    const total = qr.size + quietZone * 2;
    const cell = drawSize / total;
    ctx.save();
    ctx.fillStyle = bg;
    ctx.fillRect(x, y, drawSize, drawSize);
    ctx.fillStyle = fg;
    for (let r = 0; r < qr.size; r++) {
      for (let c = 0; c < qr.size; c++) {
        if (qr.modules[r][c]) {
          const rx = x + (c + quietZone) * cell;
          const ry = y + (r + quietZone) * cell;
          ctx.fillRect(Math.floor(rx), Math.floor(ry), Math.ceil(cell), Math.ceil(cell));
        }
      }
    }
    ctx.restore();
  }

  global.SimpleQR = { encode, toSvgString, toSvgDataUrl, drawToCanvas };
})(typeof window !== "undefined" ? window : globalThis);
