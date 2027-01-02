/* Pure-JS Offline QR Code Generator (ISO/IEC 18004, Byte Mode, ECC-M, Versions 1-10)
 * Supports up to 213 UTF-8 bytes with full Reed-Solomon ECC, mask scoring, and format/version BCH.
 */
(function (root) {
  "use strict";

  // ECC-M capacities and block structure for QR Versions 1..10
  // [totalCodewords, ecCodewordsPerBlock, numBlocksG1, dataCwG1, numBlocksG2, dataCwG2]
  var VERSION_SPECS = [
    null,
    [26, 10, 1, 16, 0, 0],
    [44, 16, 1, 28, 0, 0],
    [70, 26, 1, 44, 0, 0],
    [100, 18, 2, 32, 0, 0],
    [134, 24, 2, 43, 0, 0],
    [172, 16, 4, 27, 0, 0],
    [196, 18, 4, 31, 0, 0],
    [242, 22, 2, 38, 2, 39],
    [292, 22, 3, 36, 2, 37],
    [346, 26, 4, 43, 1, 44]
  ];

  var ALIGN_POS = [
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
    [6, 28, 50]
  ];

  var GF_EXP = new Array(512);
  var GF_LOG = new Array(256);
  (function initGalois() {
    var x = 1;
    for (var i = 0; i < 255; i++) {
      GF_EXP[i] = x;
      GF_LOG[x] = i;
      x <<= 1;
      if (x & 0x100) x ^= 0x11d;
    }
    for (var j = 255; j < 512; j++) GF_EXP[j] = GF_EXP[j - 255];
  })();

  function gfMul(a, b) {
    if (a === 0 || b === 0) return 0;
    return GF_EXP[GF_LOG[a] + GF_LOG[b]];
  }

  function rsGeneratorPoly(degree) {
    var poly = [1];
    for (var i = 0; i < degree; i++) {
      var next = new Array(poly.length + 1).fill(0);
      var factor = GF_EXP[i];
      for (var j = 0; j < poly.length; j++) {
        next[j] ^= poly[j];
        next[j + 1] ^= gfMul(poly[j], factor);
      }
      poly = next;
    }
    return poly;
  }

  function rsComputeEcc(data, ecCount) {
    var gen = rsGeneratorPoly(ecCount);
    var res = new Array(ecCount).fill(0);
    for (var i = 0; i < data.length; i++) {
      var coef = data[i] ^ res[0];
      res.shift();
      res.push(0);
      if (coef !== 0) {
        for (var j = 0; j < ecCount; j++) {
          res[j] ^= gfMul(gen[j + 1], coef);
        }
      }
    }
    return res;
  }

  function utf8Bytes(str) {
    var out = [];
    for (var i = 0; i < str.length; i++) {
      var c = str.charCodeAt(i);
      if (c < 0x80) {
        out.push(c);
      } else if (c < 0x800) {
        out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
      } else if (c >= 0xd800 && c <= 0xdbff && i + 1 < str.length) {
        var c2 = str.charCodeAt(++i);
        var cp = 0x10000 + (((c & 0x3ff) << 10) | (c2 & 0x3ff));
        out.push(
          0xf0 | (cp >> 18),
          0x80 | ((cp >> 12) & 0x3f),
          0x80 | ((cp >> 6) & 0x3f),
          0x80 | (cp & 0x3f)
        );
      } else {
        out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
      }
    }
    return out;
  }

  function pickVersion(byteLen) {
    for (var v = 1; v <= 10; v++) {
      var sp = VERSION_SPECS[v];
      var dataCap = sp[2] * sp[3] + sp[4] * sp[5];
      var countBits = v <= 9 ? 8 : 16;
      var neededBits = 4 + countBits + byteLen * 8;
      if (neededBits <= dataCap * 8) return v;
    }
    return -1;
  }

  function encodeDataAndEcc(bytes, version) {
    var sp = VERSION_SPECS[version];
    var ecPerBlock = sp[1];
    var b1Count = sp[2], b1Data = sp[3];
    var b2Count = sp[4], b2Data = sp[5];
    var totalDataCw = b1Count * b1Data + b2Count * b2Data;

    var bits = [];
    function pushBits(val, len) {
      for (var i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
    }

    // Mode indicator: Byte mode = 0100
    pushBits(0x4, 4);
    pushBits(bytes.length, version <= 9 ? 8 : 16);
    for (var i = 0; i < bytes.length; i++) pushBits(bytes[i], 8);

    // Terminator up to 4 bits
    var remBits = totalDataCw * 8 - bits.length;
    pushBits(0, Math.min(4, remBits));

    // Byte align
    while (bits.length % 8 !== 0) bits.push(0);

    var dataCw = [];
    for (var b = 0; b < bits.length; b += 8) {
      var v = 0;
      for (var k = 0; k < 8; k++) v = (v << 1) | bits[b + k];
      dataCw.push(v);
    }

    // Pad bytes 0xEC, 0x11 alternating
    var padToggle = false;
    while (dataCw.length < totalDataCw) {
      dataCw.push(padToggle ? 0x11 : 0xec);
      padToggle = !padToggle;
    }

    var blocks = [];
    var eccBlocks = [];
    var offset = 0;
    for (var g1 = 0; g1 < b1Count; g1++) {
      var d1 = dataCw.slice(offset, offset + b1Data);
      offset += b1Data;
      blocks.push(d1);
      eccBlocks.push(rsComputeEcc(d1, ecPerBlock));
    }
    for (var g2 = 0; g2 < b2Count; g2++) {
      var d2 = dataCw.slice(offset, offset + b2Data);
      offset += b2Data;
      blocks.push(d2);
      eccBlocks.push(rsComputeEcc(d2, ecPerBlock));
    }

    var finalBytes = [];
    var maxDataLen = Math.max(b1Data, b2Data);
    for (var col = 0; col < maxDataLen; col++) {
      for (var bi = 0; bi < blocks.length; bi++) {
        if (col < blocks[bi].length) finalBytes.push(blocks[bi][col]);
      }
    }
    for (var ec = 0; ec < ecPerBlock; ec++) {
      for (var ebi = 0; ebi < eccBlocks.length; ebi++) {
        finalBytes.push(eccBlocks[ebi][ec]);
      }
    }
    return finalBytes;
  }

  function makeMatrix(size) {
    var m = new Array(size);
    for (var r = 0; r < size; r++) m[r] = new Array(size).fill(false);
    return m;
  }

  function placeFinder(modules, isFunc, top, left) {
    var size = modules.length;
    for (var r = -1; r <= 7; r++) {
      for (var c = -1; c <= 7; c++) {
        var rr = top + r, cc = left + c;
        if (rr < 0 || rr >= size || cc < 0 || cc >= size) continue;
        var inOuter = r >= 0 && r <= 6 && c >= 0 && c <= 6 && (r === 0 || r === 6 || c === 0 || c === 6);
        var inInner = r >= 2 && r <= 4 && c >= 2 && c <= 4;
        modules[rr][cc] = inOuter || inInner;
        isFunc[rr][cc] = true;
      }
    }
  }

  function placeAlignment(modules, isFunc, cr, cc) {
    for (var r = -2; r <= 2; r++) {
      for (var c = -2; c <= 2; c++) {
        var dist = Math.max(Math.abs(r), Math.abs(c));
        modules[cr + r][cc + c] = (dist !== 1);
        isFunc[cr + r][cc + c] = true;
      }
    }
  }

  function drawFunctionPatterns(modules, isFunc, version) {
    var size = modules.length;
    placeFinder(modules, isFunc, 0, 0);
    placeFinder(modules, isFunc, 0, size - 7);
    placeFinder(modules, isFunc, size - 7, 0);

    // Timing patterns
    for (var i = 8; i < size - 8; i++) {
      var dark = (i % 2 === 0);
      modules[6][i] = dark;
      isFunc[6][i] = true;
      modules[i][6] = dark;
      isFunc[i][6] = true;
    }

    // Alignment patterns
    var pos = ALIGN_POS[version];
    for (var pi = 0; pi < pos.length; pi++) {
      for (var pj = 0; pj < pos.length; pj++) {
        if ((pi === 0 && pj === 0) ||
            (pi === 0 && pj === pos.length - 1) ||
            (pi === pos.length - 1 && pj === 0)) continue;
        placeAlignment(modules, isFunc, pos[pi], pos[pj]);
      }
    }

    // Reserve format info cells
    for (var f = 0; f <= 8; f++) {
      if (f !== 6) {
        isFunc[8][f] = true;
        isFunc[f][8] = true;
      }
    }
    for (var f2 = 0; f2 < 8; f2++) {
      isFunc[8][size - 1 - f2] = true;
      isFunc[size - 1 - f2][8] = true;
    }
    // Dark module
    modules[size - 8][8] = true;
    isFunc[size - 8][8] = true;

    // Reserve & draw version info for v >= 7
    if (version >= 7) {
      var rem = version;
      for (var vi = 0; vi < 12; vi++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
      var verBits = (version << 12) | rem;
      for (var k = 0; k < 18; k++) {
        var bit = ((verBits >>> k) & 1) === 1;
        var a = size - 11 + (k % 3);
        var b = Math.floor(k / 3);
        modules[a][b] = bit;
        isFunc[a][b] = true;
        modules[b][a] = bit;
        isFunc[b][a] = true;
      }
    }
  }

  function drawCodewords(modules, isFunc, codewords) {
    var size = modules.length;
    var bitIdx = 0;
    var totalBits = codewords.length * 8;
    for (var right = size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (var vert = 0; vert < size; vert++) {
        for (var j = 0; j < 2; j++) {
          var col = right - j;
          var upward = ((right + 1) & 2) === 0;
          var row = upward ? (size - 1 - vert) : vert;
          if (!isFunc[row][col]) {
            var bit = false;
            if (bitIdx < totalBits) {
              bit = ((codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1) === 1;
            }
            modules[row][col] = bit;
            bitIdx++;
          }
        }
      }
    }
  }

  function maskBit(mask, r, c) {
    switch (mask) {
      case 0: return ((r + c) % 2) === 0;
      case 1: return (r % 2) === 0;
      case 2: return (c % 3) === 0;
      case 3: return ((r + c) % 3) === 0;
      case 4: return ((Math.floor(r / 2) + Math.floor(c / 3)) % 2) === 0;
      case 5: return ((r * c) % 2 + (r * c) % 3) === 0;
      case 6: return (((r * c) % 2 + (r * c) % 3) % 2) === 0;
      case 7: return (((r + c) % 2 + (r * c) % 3) % 2) === 0;
      default: return false;
    }
  }

  function drawFormatInfo(modules, mask) {
    var size = modules.length;
    // ECC-M format indicator bits = 00
    var data = (0 << 3) | mask;
    var rem = data;
    for (var i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    var bits = ((data << 10) | rem) ^ 0x5412;

    // First copy around top-left finder: MSB (bit 14) at (8,0) -> LSB (bit 0) at (0,8)
    for (var j = 0; j <= 5; j++) modules[8][j] = ((bits >>> (14 - j)) & 1) === 1;
    modules[8][7] = ((bits >>> 8) & 1) === 1;
    modules[8][8] = ((bits >>> 7) & 1) === 1;
    modules[7][8] = ((bits >>> 6) & 1) === 1;
    for (var k = 0; k <= 5; k++) modules[5 - k][8] = ((bits >>> (5 - k)) & 1) === 1;

    // Second copy: bottom-left (bits 14..8) stops above dark module (size-8,8); top-right (bits 7..0) starts at (8,size-8)
    for (var a = 0; a < 7; a++) modules[size - 1 - a][8] = ((bits >>> (14 - a)) & 1) === 1;
    for (var b = 0; b < 8; b++) modules[8][size - 8 + b] = ((bits >>> (7 - b)) & 1) === 1;
  }

  function penaltyScore(modules) {
    var size = modules.length;
    var score = 0;
    // Rule 1: runs of same color >= 5
    for (var r = 0; r < size; r++) {
      var runColor = modules[r][0], runLen = 1;
      for (var c = 1; c < size; c++) {
        if (modules[r][c] === runColor) {
          runLen++;
        } else {
          if (runLen >= 5) score += 3 + (runLen - 5);
          runColor = modules[r][c];
          runLen = 1;
        }
      }
      if (runLen >= 5) score += 3 + (runLen - 5);
    }
    for (var c2 = 0; c2 < size; c2++) {
      var rCol = modules[0][c2], rLen = 1;
      for (var r2 = 1; r2 < size; r2++) {
        if (modules[r2][c2] === rCol) {
          rLen++;
        } else {
          if (rLen >= 5) score += 3 + (rLen - 5);
          rCol = modules[r2][c2];
          rLen = 1;
        }
      }
      if (rLen >= 5) score += 3 + (rLen - 5);
    }
    // Rule 2: 2x2 blocks
    for (var y = 0; y < size - 1; y++) {
      for (var x = 0; x < size - 1; x++) {
        var v = modules[y][x];
        if (v === modules[y][x + 1] && v === modules[y + 1][x] && v === modules[y + 1][x + 1]) {
          score += 3;
        }
      }
    }
    // Rule 4: dark ratio balance
    var dark = 0;
    for (var ry = 0; ry < size; ry++) {
      for (var cx = 0; cx < size; cx++) if (modules[ry][cx]) dark++;
    }
    var pct = (dark * 100) / (size * size);
    score += Math.floor(Math.abs(pct - 50) / 5) * 10;
    return score;
  }

  function cloneMatrix(m) {
    return m.map(function (row) { return row.slice(); });
  }

  function encodeMatrix(text) {
    var clean = String(text || "").trim();
    if (!clean) return null;
    var bytes = utf8Bytes(clean);
    var version = pickVersion(bytes.length);
    if (version < 1) return null;

    var size = 17 + version * 4;
    var modules = makeMatrix(size);
    var isFunc = makeMatrix(size);
    drawFunctionPatterns(modules, isFunc, version);
    var codewords = encodeDataAndEcc(bytes, version);
    drawCodewords(modules, isFunc, codewords);

    var bestMask = 0;
    var bestScore = Infinity;
    var bestGrid = null;
    for (var mask = 0; mask < 8; mask++) {
      var cand = cloneMatrix(modules);
      for (var r = 0; r < size; r++) {
        for (var c = 0; c < size; c++) {
          if (!isFunc[r][c] && maskBit(mask, r, c)) {
            cand[r][c] = !cand[r][c];
          }
        }
      }
      drawFormatInfo(cand, mask);
      var sc = penaltyScore(cand);
      if (sc < bestScore) {
        bestScore = sc;
        bestMask = mask;
        bestGrid = cand;
      }
    }
    return { size: size, version: version, mask: bestMask, modules: bestGrid };
  }

  function renderSvg(text, sizePx, fgColor, bgColor, margin) {
    var qr = encodeMatrix(text);
    if (!qr) return "";
    var s = Number(sizePx || 200);
    var m = margin == null ? 4 : Number(margin);
    var fg = fgColor || "#000000";
    var bg = bgColor || "#FFFFFF";
    var total = qr.size + m * 2;
    var path = [];
    for (var r = 0; r < qr.size; r++) {
      for (var c = 0; c < qr.size; c++) {
        if (qr.modules[r][c]) {
          path.push("M" + (c + m) + "," + (r + m) + "h1v1h-1z");
        }
      }
    }
    return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + total + ' ' + total + '" width="' + s + '" height="' + s + '" shape-rendering="crispEdges" role="img" aria-label="Scannable QR code">' +
      '<rect width="100%" height="100%" fill="' + bg + '"/>' +
      '<path d="' + path.join("") + '" fill="' + fg + '"/></svg>';
  }

  function renderCanvas(text, sizePx, fgColor, bgColor, margin) {
    if (typeof document === "undefined") return null;
    var qr = encodeMatrix(text);
    if (!qr) return null;
    var target = Number(sizePx || 512);
    var m = margin == null ? 4 : Number(margin);
    var fg = fgColor || "#000000";
    var bg = bgColor || "#FFFFFF";
    var total = qr.size + m * 2;
    var scale = Math.max(2, Math.floor(target / total));
    var px = total * scale;
    var canvas = document.createElement("canvas");
    canvas.width = px;
    canvas.height = px;
    var ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, px, px);
    ctx.fillStyle = fg;
    for (var r = 0; r < qr.size; r++) {
      for (var c = 0; c < qr.size; c++) {
        if (qr.modules[r][c]) {
          ctx.fillRect((c + m) * scale, (r + m) * scale, scale, scale);
        }
      }
    }
    return canvas;
  }

  function renderPngDataUrl(text, sizePx, fgColor, bgColor) {
    var canvas = renderCanvas(text, sizePx || 512, fgColor || "#000000", bgColor || "#FFFFFF", 4);
    if (!canvas) return "";
    try {
      return canvas.toDataURL("image/png");
    } catch (e) {
      return "";
    }
  }

  function renderPosterCanvas(text, opts) {
    if (typeof document === "undefined") return null;
    var o = opts || {};
    var title = String(o.title || "MEDBUTRACK");
    var subtitle = String(o.subtitle || "Scan to Open / Install App");
    var guideTitle = o.guideTitle ? String(o.guideTitle) : "";
    var guideAccent = o.guideAccent ? String(o.guideAccent) : "#059669";
    var guideLines = Array.isArray(o.guideLines)
      ? o.guideLines.map(function (ln) { return String(ln || "").trim(); }).filter(Boolean)
      : [];
    var url = String(text || "").trim();
    var qrCanvas = renderCanvas(url, 600, "#000000", "#FFFFFF", 4);
    if (!qrCanvas) return null;

    var w = 820;
    var baseH = guideLines.length > 0 ? 900 : 980;
    var lineH = 30;
    var cardPadTop = guideTitle ? 54 : 26;
    var cardH = guideLines.length > 0 ? (cardPadTop + guideLines.length * lineH + 22) : 0;
    var h = guideLines.length > 0 ? (baseH + cardH + 40) : baseH;
    var canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    var ctx = canvas.getContext("2d");
    if (!ctx) return null;

    ctx.fillStyle = "#FFFFFF";
    ctx.fillRect(0, 0, w, h);

    // Top brand accent strip
    ctx.fillStyle = "#0B4F6C";
    ctx.fillRect(0, 0, w, 18);

    // Title
    ctx.fillStyle = "#0B4F6C";
    ctx.font = "800 44px system-ui, -apple-system, Segoe UI, sans-serif";
    ctx.textAlign = "center";
    ctx.fillText(title, w / 2, 92);

    ctx.fillStyle = "#334155";
    ctx.font = "600 24px system-ui, -apple-system, Segoe UI, sans-serif";
    ctx.fillText(subtitle, w / 2, 134);

    // Frame around QR
    var qrDrawSize = 560;
    var qrX = (w - qrDrawSize) / 2;
    var qrY = 178;
    ctx.strokeStyle = "#CBD5E1";
    ctx.lineWidth = 3;
    ctx.strokeRect(qrX - 18, qrY - 18, qrDrawSize + 36, qrDrawSize + 36);
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(qrCanvas, qrX, qrY, qrDrawSize, qrDrawSize);

    // URL footer (wrapped cleanly on 2 lines if long)
    ctx.fillStyle = "#0B4F6C";
    ctx.font = "700 20px monospace";
    var line1 = url;
    var line2 = "";
    if (url.length > 46) {
      var splitIdx = url.indexOf("/", 8);
      if (splitIdx > 0 && splitIdx < url.length - 1) {
        var nextSlash = url.indexOf("/", splitIdx + 1);
        var cut = (nextSlash > 0 && nextSlash <= 48) ? nextSlash : 46;
        line1 = url.slice(0, cut);
        line2 = url.slice(cut);
      } else {
        line1 = url.slice(0, 46);
        line2 = url.slice(46);
      }
    }
    ctx.fillText(line1, w / 2, 814);
    if (line2) {
      ctx.fillStyle = "#64748B";
      ctx.font = "600 18px monospace";
      ctx.fillText(line2.length > 52 ? line2.slice(0, 52) + "…" : line2, w / 2, 846);
    }

    if (guideLines.length > 0) {
      var cardX = 48;
      var cardY = 878;
      var cardW = w - cardX * 2;
      ctx.fillStyle = "#F8FAFC";
      ctx.fillRect(cardX, cardY, cardW, cardH);
      ctx.strokeStyle = guideAccent;
      ctx.lineWidth = 3;
      ctx.strokeRect(cardX, cardY, cardW, cardH);

      // Left accent bar
      ctx.fillStyle = guideAccent;
      ctx.fillRect(cardX, cardY, 10, cardH);

      var yCursor = cardY + 34;
      ctx.textAlign = "left";
      if (guideTitle) {
        ctx.fillStyle = guideAccent;
        ctx.font = "800 21px system-ui, -apple-system, Segoe UI, sans-serif";
        ctx.fillText(guideTitle, cardX + 26, yCursor);
        yCursor += 30;
      }
      ctx.fillStyle = "#0F172A";
      ctx.font = "600 19px system-ui, -apple-system, Segoe UI, sans-serif";
      for (var i = 0; i < guideLines.length; i++) {
        var gl = guideLines[i];
        var clipped = gl.length > 68 ? (gl.slice(0, 67) + "…") : gl;
        ctx.fillText(clipped, cardX + 26, yCursor);
        yCursor += lineH;
      }
    } else {
      ctx.fillStyle = "#059669";
      ctx.font = "700 22px system-ui, -apple-system, Segoe UI, sans-serif";
      ctx.fillText("Scan with Phone Camera • Instant Access", w / 2, 922);
    }

    return canvas;
  }

  function renderPosterPngBlob(text, opts, callback) {
    var canvas = renderPosterCanvas(text, opts);
    if (!canvas) {
      callback(null);
      return;
    }
    if (canvas.toBlob) {
      canvas.toBlob(function (blob) { callback(blob); }, "image/png");
    } else {
      callback(null);
    }
  }

  root.MedbutrackQR = {
    encodeMatrix: encodeMatrix,
    renderSvg: renderSvg,
    renderPngDataUrl: renderPngDataUrl,
    renderPosterCanvas: renderPosterCanvas,
    renderPosterPngBlob: renderPosterPngBlob
  };
})(typeof window !== "undefined" ? window : (typeof global !== "undefined" ? global : this));
