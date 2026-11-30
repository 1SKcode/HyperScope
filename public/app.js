/**
 * HyperScope — WebGL2 GPU codebase visualizer with world-space multi-column code rendering.
 */

(() => {
  "use strict";

  // 
  const glCanvas = document.getElementById("gl-canvas");
  const ovCanvas = document.getElementById("overlay-canvas");
  const ovCtx = ovCanvas.getContext("2d");
  const viewportWrap = document.getElementById("viewport-wrap");

  const repoSelect = document.getElementById("repo-select");
  const presetSelect = document.getElementById("preset-select");
  const statFps = document.getElementById("stat-fps");
  const statNodes = document.getElementById("stat-nodes");
  const statLines = document.getElementById("stat-lines");
  const breadcrumbsEl = document.getElementById("breadcrumbs");
  const zoomBadgeEl = document.getElementById("zoom-badge");
  const legendBarEl = document.getElementById("legend-bar");
  const loadingOverlay = document.getElementById("loading-overlay");
  const loadingText = document.getElementById("loading-text");

  const searchInput = document.getElementById("search-input");
  const searchClear = document.getElementById("search-clear");
  const searchMeta = document.getElementById("search-meta");
  const searchResultsEl = document.getElementById("search-results");

  const inspEmpty = document.getElementById("inspector-empty");
  const inspContent = document.getElementById("inspector-content");
  const inspBadge = document.getElementById("insp-badge");
  const inspName = document.getElementById("insp-name");
  const inspPath = document.getElementById("insp-path");
  const inspLines = document.getElementById("insp-lines");
  const inspSize = document.getElementById("insp-size");
  const inspShare = document.getElementById("insp-share");
  const inspChildrenWrap = document.getElementById("insp-children-wrap");
  const inspChildrenEl = document.getElementById("insp-children");
  const inspCodeWrap = document.getElementById("insp-code-wrap");
  const inspCodeEl = document.getElementById("insp-code");

  const historyListEl = document.getElementById("history-list");
  const bookmarksListEl = document.getElementById("bookmarks-list");

  // 
  let currentRepo = null;
  let meta = null;
  let nodeCount = 0;
  let rectsF32 = null; // Float32Array view of layout.bin (8 floats per node)
  let flagsU32 = null; // Uint32Array view of layout.bin
  let childrenMap = null; // Map<parentId, number[]>

  // Camera in world coordinates (world is [0..worldW] x [0..worldH])
  const cam = {
    x: 8000,
    y: 5000,
    scale: 0.08, // pixels per world unit
    tx: 8000,
    ty: 5000,
    tScale: 0.08,
    minScale: 0.02,
    maxScale: 2500.0,
  };

  let showCode = true;
  let showLabels = true;
  let colorMode = 0; // 0 = language, 1 = depth, 2 = heat
  let visualPreset = "default";

  let hoveredId = -1;
  let selectedId = -1;
  let searchMatchSet = null; // Set<nodeId> when search query active
  let searchHighlightBuf = null; // Float32Array (nodeCount) for GPU match glow

  const historyStack = [];
  let historyPtr = -1;
  let bookmarks = [];

  // LRU cache for streamed file contents
  const fileCache = new Map();
  const pendingFetches = new Set();
  const MAX_CACHE = 140;

  // 
  const gl = glCanvas.getContext("webgl2", {
    antialias: false,
    alpha: false,
    powerPreference: "high-performance",
  });
  if (!gl) {
    alert("WebGL2 is required for HyperScope GPU rendering.");
    return;
  }

  const VERT_SRC = `#version 300 es
    precision highp float;

    layout(location = 0) in vec2 aCorner;      // [0..1, 0..1]
    layout(location = 1) in vec4 aRect;        // x, y, w, h (world)
    layout(location = 2) in vec4 aColorFlags;  // r, g, b, flagsBitsAsFloat
    layout(location = 3) in float aHighlight;  // 0 = normal, 1 = search match, -1 = dimmed

    uniform vec2 uCamPos;
    uniform float uScale;
    uniform vec2 uResolution;
    uniform int uColorMode;
    uniform float uSelectedId;
    uniform float uHoveredId;
    uniform float uPresetNeon;

    out vec2 vUv;
    out vec2 vScreenSize;
    out vec3 vColor;
    out float vIsDir;
    out float vDepth;
    out float vState; // 0 normal, 1 hover, 2 selected, 3 match, -1 dimmed

    vec3 hsl2rgb(vec3 c) {
      vec3 rgb = clamp(abs(mod(c.x * 6.0 + vec3(0.0, 4.0, 2.0), 6.0) - 3.0) - 1.0, 0.0, 1.0);
      return c.z + c.y * (rgb - 0.5) * (1.0 - abs(2.0 * c.z - 1.0));
    }

    void main() {
      vec2 screenMin = (aRect.xy - uCamPos) * uScale + uResolution * 0.5;
      vec2 screenSize = aRect.zw * uScale;

      // Frustum + sub-pixel culling in vertex shader for blazing 120+ FPS
      if (screenSize.x < 0.35 || screenSize.y < 0.35 ||
          screenMin.x + screenSize.x < 0.0 || screenMin.x > uResolution.x ||
          screenMin.y + screenSize.y < 0.0 || screenMin.y > uResolution.y) {
        gl_Position = vec4(-2.0, -2.0, 0.0, 1.0);
        return;
      }

      vec2 posPx = screenMin + aCorner * screenSize;
      vec2 ndc = (posPx / uResolution) * 2.0 - 1.0;
      ndc.y = -ndc.y;
      gl_Position = vec4(ndc, 0.0, 1.0);

      vUv = aCorner;
      vScreenSize = screenSize;

      uint flags = floatBitsToUint(aColorFlags.w);
      vIsDir = float(flags & 1u);
      float depth = float((flags >> 5u) & 31u);
      vDepth = depth;

      vec3 baseCol = aColorFlags.rgb;
      if (uColorMode == 1) {
        baseCol = hsl2rgb(vec3(fract(0.55 + depth * 0.09), 0.78, 0.58));
      } else if (uColorMode == 2) {
        float areaHeat = clamp(log2(aRect.z * aRect.w + 1.0) / 22.0, 0.0, 1.0);
        baseCol = mix(vec3(0.14, 0.48, 0.85), vec3(0.98, 0.35, 0.38), areaHeat);
      }
      if (uPresetNeon > 0.5) {
        baseCol = min(baseCol * 1.25, vec3(1.0));
      }
      vColor = baseCol;

      float id = float(gl_InstanceID);
      if (id == uSelectedId) vState = 2.0;
      else if (id == uHoveredId) vState = 1.0;
      else if (aHighlight > 0.5) vState = 3.0;
      else if (aHighlight < -0.5) vState = -1.0;
      else vState = 0.0;
    }
  `;

  const FRAG_SRC = `#version 300 es
    precision highp float;

    in vec2 vUv;
    in vec2 vScreenSize;
    in vec3 vColor;
    in float vIsDir;
    in float vDepth;
    in float vState;

    uniform float uPresetNeon;
    out vec4 outColor;

    void main() {
      vec2 px = vUv * vScreenSize;
      float dEdge = min(min(px.x, vScreenSize.x - px.x), min(px.y, vScreenSize.y - px.y));

      // Crisp 1px border (2px when selected)
      float borderPx = (vState > 1.5 && vState < 2.5) ? 2.0 : 1.0;
      float isBorder = 1.0 - smoothstep(borderPx - 0.35, borderPx + 0.35, dEdge);

      // Dark interior with subtle depth lift + neon wireframe border
      float depthLift = clamp(vDepth * 0.008, 0.0, 0.08);
      vec3 bgFill;
      vec3 borderCol;

      if (vIsDir > 0.5) {
        bgFill = vec3(0.035, 0.045, 0.062) + vec3(depthLift * 0.5);
        borderCol = mix(vColor * 0.65, vec3(0.32, 0.42, 0.52), 0.35);
      } else {
        float tint = uPresetNeon > 0.5 ? 0.14 : 0.085;
        bgFill = vec3(0.045, 0.055, 0.075) + vColor * tint;
        borderCol = vColor * 0.88;
      }

      // Tiny boxes (< 3px) blend softly into glowing circuit texture
      float tinyMix = 1.0 - smoothstep(1.2, 4.0, min(vScreenSize.x, vScreenSize.y));
      vec3 col = mix(bgFill, borderCol, max(isBorder, tinyMix * 0.55));

      if (vState < -0.5) {
        // Dimmed when search filter active
        col *= 0.22;
      } else if (vState > 2.5) {
        // Search match highlight
        col = mix(col, vec3(0.98, 0.82, 0.25), isBorder > 0.5 ? 0.95 : 0.28);
      } else if (vState > 1.5) {
        // Selected
        col = mix(col, vec3(1.0, 1.0, 1.0), isBorder > 0.5 ? 0.95 : 0.16);
      } else if (vState > 0.5) {
        // Hovered
        col = mix(col, vec3(0.85, 0.96, 1.0), isBorder > 0.5 ? 0.85 : 0.14);
      }

      outColor = vec4(col, 1.0);
    }
  `;

  function compileShader(type, src) {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
      throw new Error(gl.getShaderInfoLog(s));
    }
    return s;
  }

  const prog = gl.createProgram();
  gl.attachShader(prog, compileShader(gl.VERTEX_SHADER, VERT_SRC));
  gl.attachShader(prog, compileShader(gl.FRAGMENT_SHADER, FRAG_SRC));
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    throw new Error(gl.getProgramInfoLog(prog));
  }

  const uniforms = {
    uCamPos: gl.getUniformLocation(prog, "uCamPos"),
    uScale: gl.getUniformLocation(prog, "uScale"),
    uResolution: gl.getUniformLocation(prog, "uResolution"),
    uColorMode: gl.getUniformLocation(prog, "uColorMode"),
    uSelectedId: gl.getUniformLocation(prog, "uSelectedId"),
    uHoveredId: gl.getUniformLocation(prog, "uHoveredId"),
    uPresetNeon: gl.getUniformLocation(prog, "uPresetNeon"),
  };

  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);

  // Quad corners (triangle strip)
  const quadBuf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, quadBuf);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

  // Instance buffer (layout.bin uploaded directly!)
  const instBuf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, instBuf);
  gl.enableVertexAttribArray(1);
  gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 32, 0);
  gl.vertexAttribDivisor(1, 1);

  gl.enableVertexAttribArray(2);
  gl.vertexAttribPointer(2, 4, gl.FLOAT, false, 32, 16);
  gl.vertexAttribDivisor(2, 1);

  // Highlight instance buffer (search match / dim)
  const hlBuf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, hlBuf);
  gl.enableVertexAttribArray(3);
  gl.vertexAttribPointer(3, 1, gl.FLOAT, false, 4, 0);
  gl.vertexAttribDivisor(3, 1);

  gl.bindVertexArray(null);

  // 
  function fmtNum(n) {
    if (n >= 1e6) return (n / 1e6).toFixed(2) + "M";
    if (n >= 1e3) return (n / 1e3).toFixed(1) + "K";
    return String(n);
  }

  function fmtBytes(b) {
    if (b >= 1e9) return (b / 1e9).toFixed(2) + " GB";
    if (b >= 1e6) return (b / 1e6).toFixed(2) + " MB";
    if (b >= 1e3) return (b / 1e3).toFixed(1) + " KB";
    return b + " B";
  }

  function rgbCss(langId) {
    if (!meta || !meta.palette[langId]) return "#38bdf8";
    const [r, g, b] = meta.palette[langId].rgb;
    return `rgb(${Math.round(r * 255)}, ${Math.round(g * 255)}, ${Math.round(b * 255)})`;
  }

  function worldToScreen(wx, wy, vw, vh) {
    return [
      (wx - cam.x) * cam.scale + vw * 0.5,
      (wy - cam.y) * cam.scale + vh * 0.5,
    ];
  }

  function screenToWorld(sx, sy, vw, vh) {
    return [
      (sx - vw * 0.5) / cam.scale + cam.x,
      (sy - vh * 0.5) / cam.scale + cam.y,
    ];
  }

  // Hit test: deepest node containing (wx, wy)
  function pickNodeAt(wx, wy) {
    if (!rectsF32 || nodeCount === 0) return -1;
    // Traverse in reverse BFS order (deepest leaves first -> instant hit!)
    for (let i = nodeCount - 1; i >= 0; i--) {
      const o = i * 8;
      const x = rectsF32[o];
      const y = rectsF32[o + 1];
      const w = rectsF32[o + 2];
      const h = rectsF32[o + 3];
      if (wx >= x && wx <= x + w && wy >= y && wy <= y + h) {
        return i;
      }
    }
    return -1;
  }

  function resetCamera(instant = false) {
    if (!meta) return;
    const vw = viewportWrap.clientWidth || 1000;
    const vh = viewportWrap.clientHeight || 700;
    const pad = 14;
    const s = Math.min((vw - pad * 2) / meta.worldW, (vh - pad * 2) / meta.worldH);
    cam.tx = meta.worldW * 0.5;
    cam.ty = meta.worldH * 0.5;
    cam.tScale = s;
    cam.minScale = s * 0.65;
    if (instant) {
      cam.x = cam.tx;
      cam.y = cam.ty;
      cam.scale = cam.tScale;
    }
  }

  function flyToNode(id) {
    if (id < 0 || id >= nodeCount || !rectsF32) return;
    const o = id * 8;
    const x = rectsF32[o];
    const y = rectsF32[o + 1];
    const w = rectsF32[o + 2];
    const h = rectsF32[o + 3];
    if (w <= 0 || h <= 0) return;

    const vw = viewportWrap.clientWidth || 1000;
    const vh = viewportWrap.clientHeight || 700;
    cam.tx = x + w * 0.5;
    cam.ty = y + h * 0.5;
    const targetScale = Math.min((vw * 0.78) / w, (vh * 0.78) / h);
    cam.tScale = Math.max(cam.minScale, Math.min(cam.maxScale, targetScale));
  }

  // 
  const KW_SET = new Set([
    "const", "let", "var", "function", "return", "if", "else", "for", "while", "do",
    "switch", "case", "default", "break", "continue", "goto", "class", "struct", "union",
    "enum", "namespace", "template", "typename", "using", "typedef", "public", "private",
    "protected", "virtual", "override", "final", "inline", "constexpr", "static", "extern",
    "friend", "explicit", "operator", "new", "delete", "sizeof", "alignof", "decltype",
    "void", "int", "char", "short", "long", "float", "double", "unsigned", "signed", "bool",
    "auto", "true", "false", "nullptr", "NULL", "this", "super", "try", "catch", "throw",
    "noexcept", "uint8_t", "uint16_t", "uint32_t", "uint64_t", "int8_t", "int16_t", "int32_t",
    "int64_t", "size_t", "ptrdiff_t", "uintptr_t", "intptr_t", "def", "import", "from", "as",
    "except", "finally", "with", "async", "await", "yield", "lambda", "pass", "None", "True",
    "False", "fn", "pub", "impl", "trait", "match", "mut", "use", "mod", "crate", "where",
    "macro", "extern", "export", "extends", "implements", "interface", "type", "typeof",
    "instanceof", "in", "of", "and", "or", "not", "is"
  ]);

  const TOKEN_RE = /(\/\/.*$|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\b[A-Za-z_]\w*\b|\b0x[0-9a-fA-F]+\b|\b\d+(?:\.\d+)?\b|[^\s"'A-Za-z0-9_]+)/g;

  function drawSyntaxLine(ctx, rawText, x, y, maxX, charW) {
    // Expand tabs cleanly to 2 spaces
    const text = rawText.indexOf("\t") >= 0 ? rawText.replace(/\t/g, "  ") : rawText;
    const trimmed = text.trimStart();
    if (!trimmed) return;

    // Whole-line comments
    if (trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith(" *") || (trimmed.startsWith("#") && !trimmed.startsWith("#include") && !trimmed.startsWith("#define") && !trimmed.startsWith("#if") && !trimmed.startsWith("#else") && !trimmed.startsWith("#endif") && !trimmed.startsWith("#pragma"))) {
      ctx.fillStyle = "#5b6980";
      ctx.fillText(text, x, y);
      return;
    }

    // Preprocessor directives
    if (trimmed.startsWith("#")) {
      ctx.fillStyle = "#c084fc";
      ctx.fillText(text, x, y);
      return;
    }

    // Fast exact monospace cursor positioning (using measured charW)
    const maxChars = Math.max(1, Math.floor((maxX - x) / charW));
    const slice = text.length > maxChars ? text.slice(0, maxChars) : text;

    TOKEN_RE.lastIndex = 0;
    let match;
    while ((match = TOKEN_RE.exec(slice)) !== null) {
      const tok = match[0];
      const tx = x + match.index * charW;
      if (tx >= maxX) break;

      const c0 = tok.charCodeAt(0);
      if (tok.startsWith("//")) {
        ctx.fillStyle = "#5b6980";
      } else if (c0 === 34 || c0 === 39) { // " or '
        ctx.fillStyle = "#86efac";
      } else if (c0 >= 48 && c0 <= 57) { // 0-9
        ctx.fillStyle = "#fbbf24";
      } else if ((c0 >= 65 && c0 <= 90) || (c0 >= 97 && c0 <= 122) || c0 === 95) {
        if (KW_SET.has(tok)) {
          ctx.fillStyle = "#f472b6";
        } else if (c0 >= 65 && c0 <= 90 && tok.length > 1) {
          ctx.fillStyle = "#67e8f9";
        } else {
          ctx.fillStyle = "#dbe4f0";
        }
      } else {
        ctx.fillStyle = "#94a3b8";
      }
      ctx.fillText(tok, tx, y);
    }
  }

  function requestFileContent(relPath) {
    if (!currentRepo || !relPath) return null;
    if (fileCache.has(relPath)) {
      const val = fileCache.get(relPath);
      fileCache.delete(relPath);
      fileCache.set(relPath, val);
      return val;
    }
    if (pendingFetches.has(relPath) || pendingFetches.size >= 8) return null;
    pendingFetches.add(relPath);

    fetch(`/api/repo/${encodeURIComponent(currentRepo)}/file?path=${encodeURIComponent(relPath)}&limit=12000`)
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (data && data.lines) {
          if (fileCache.size >= MAX_CACHE) {
            const oldest = fileCache.keys().next().value;
            fileCache.delete(oldest);
          }
          fileCache.set(relPath, data.lines);
        }
      })
      .catch(() => {})
      .finally(() => pendingFetches.delete(relPath));
    return null;
  }

  /**
   * World-space multi-column code layout: each line maps to a fixed world
   * coordinate inside the file rect so zooming scales smoothly from minimap to text.
   */
  function drawFileCodeWorldSpace(ctx, nodeIdx, sx, sy, sw, sh, vw, vh) {
    const totalLines = Math.max(1, meta.lines[nodeIdx]);
    const headerH = Math.min(20, Math.max(13, sh * 0.04));
    const padX = Math.max(4, sw * 0.012);
    const padTop = headerH + Math.max(3, sh * 0.008);
    const padBot = Math.max(4, sh * 0.008);

    const innerX = sx + padX;
    const innerY = sy + padTop;
    const innerW = sw - padX * 2;
    const innerH = sh - padTop - padBot;
    if (innerW <= 20 || innerH <= 16) return;

    // Choose column count from world aspect ratio (constant across zoom levels!)
    const o = nodeIdx * 8;
    const ww = rectsF32[o + 2];
    const wh = rectsF32[o + 3];
    const cols = Math.max(1, Math.min(totalLines, Math.round(Math.sqrt((ww * totalLines) / (Math.max(1e-6, wh) * 38)))));
    const linesPerCol = Math.ceil(totalLines / cols);

    const colGap = cols > 1 ? Math.max(6, Math.min(24, innerW * 0.012)) : 0;
    const colW = (innerW - colGap * (cols - 1)) / cols;
    const lineH = innerH / linesPerCol;

    // Fetch real lines once box is large enough to show minimap or code
    const lines = requestFileContent(meta.paths[nodeIdx]);
    if (!lines || lines.length === 0) return;

    // Visible clip region intersected with viewport
    const visX0 = Math.max(0, sx + 1);
    const visY0 = Math.max(0, innerY);
    const visX1 = Math.min(vw, sx + sw - 1);
    const visY1 = Math.min(vh, sy + sh - 1);
    if (visX1 <= visX0 || visY1 <= visY0) return;

    ctx.save();
    ctx.beginPath();
    ctx.rect(visX0, visY0, visX1 - visX0, visY1 - visY0);
    ctx.clip();

    // Subtle dark code page backdrop
    ctx.fillStyle = "rgba(8, 11, 16, 0.86)";
    ctx.fillRect(visX0, visY0, visX1 - visX0, visY1 - visY0);

    // Determine visible column range
    const colStride = colW + colGap;
    const firstCol = Math.max(0, Math.floor((visX0 - innerX) / colStride));
    const lastCol = Math.min(cols - 1, Math.floor((visX1 - innerX) / colStride));

    // Determine visible line range within each column
    const firstRow = Math.max(0, Math.floor((visY0 - innerY) / lineH));
    const lastRow = Math.min(linesPerCol - 1, Math.ceil((visY1 - innerY) / lineH));

    // Decide LOD: Readable text vs crisp real-content minimap bars
    const fontSize = Math.min(lineH * 0.78, colW / 34);
    const drawText = lineH >= 6.5 && fontSize >= 5.5;

    if (drawText) {
      ctx.font = `${fontSize.toFixed(2)}px Consolas, "Cascadia Code", "Courier New", monospace`;
      const charW = ctx.measureText("M").width;
      const maxLineDigits = String(totalLines).length;
      const gutterChars = maxLineDigits + 1.5;
      const gutterW = gutterChars * charW;
      const showGutter = colW > gutterW + charW * 12;
      const codeOffset = showGutter ? gutterW + charW * 0.6 : 2;

      for (let c = firstCol; c <= lastCol; c++) {
        const cx = innerX + c * colStride;
        const cMaxX = cx + colW - 2;

        // Subtle column divider
        if (c > 0) {
          ctx.fillStyle = "rgba(56, 189, 248, 0.14)";
          ctx.fillRect(cx - colGap * 0.5, visY0, 1, visY1 - visY0);
        }

        // Clip individual column horizontally so long lines never bleed into next column
        ctx.save();
        ctx.beginPath();
        ctx.rect(Math.max(visX0, cx), visY0, Math.min(visX1, cx + colW) - Math.max(visX0, cx), visY1 - visY0);
        ctx.clip();

        for (let r = firstRow; r <= lastRow; r++) {
          const lineIdx = c * linesPerCol + r;
          if (lineIdx >= lines.length) break;
          const ly = innerY + r * lineH + (lineH - fontSize) * 0.25;

          if (showGutter) {
            ctx.fillStyle = "#475569";
            const numStr = String(lineIdx + 1).padStart(maxLineDigits, " ");
            ctx.fillText(numStr, cx + 2, ly);
          }

          drawSyntaxLine(ctx, lines[lineIdx], cx + codeOffset, ly, cMaxX, charW);
        }
        ctx.restore();
      }
    } else if (lineH >= 0.7) {
      // Crisp real-code minimap LOD (uses actual indentation & line length!)
      const step = Math.max(1, Math.floor(1.8 / Math.max(0.1, lineH)));
      const barH = Math.max(1.0, Math.min(2.4, lineH * 0.65));
      const scaleX = colW / 96;

      for (let c = firstCol; c <= lastCol; c++) {
        const cx = innerX + c * colStride;
        if (c > 0) {
          ctx.fillStyle = "rgba(56, 189, 248, 0.10)";
          ctx.fillRect(cx - colGap * 0.5, visY0, 1, visY1 - visY0);
        }

        for (let r = firstRow; r <= lastRow; r += step) {
          const lineIdx = c * linesPerCol + r;
          if (lineIdx >= lines.length) break;
          const raw = lines[lineIdx];
          if (!raw) continue;
          const trimmed = raw.trimStart();
          if (!trimmed) continue;

          const indent = raw.length - trimmed.length;
          const len = Math.min(92 - indent, trimmed.length);
          if (len <= 0) continue;

          if (trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*")) {
            ctx.fillStyle = "rgba(91, 105, 128, 0.45)";
          } else if (trimmed.startsWith("#")) {
            ctx.fillStyle = "rgba(192, 132, 252, 0.45)";
          } else {
            ctx.fillStyle = "rgba(186, 210, 238, 0.36)";
          }

          const bx = cx + Math.min(colW * 0.7, indent * scaleX);
          const bw = Math.min(cx + colW - bx, Math.max(2, len * scaleX));
          ctx.fillRect(bx, innerY + r * lineH, bw, barH);
        }
      }
    }

    ctx.restore();
  }

  // 
  function renderOverlay(vw, vh, dpr) {
    ovCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ovCtx.clearRect(0, 0, vw, vh);
    if (!rectsF32 || !meta) return;

    const minLabelW = visualPreset === "dense" ? 36 : 52;
    const minLabelH = visualPreset === "dense" ? 13 : 16;

    let labelsDrawn = 0;
    const maxLabels = visualPreset === "dense" ? 550 : 320;
    let codeBoxesDrawn = 0;
    const placedLabels = [];

    const overlapsExisting = (x0, y0, x1, y1) => {
      for (let k = 0; k < placedLabels.length; k++) {
        const b = placedLabels[k];
        if (x0 < b[2] && x1 > b[0] && y0 < b[3] && y1 > b[1]) return true;
      }
      return false;
    };

    ovCtx.textBaseline = "top";

    for (let i = 1; i < nodeCount; i++) {
      const o = i * 8;
      const wx = rectsF32[o];
      const wy = rectsF32[o + 1];
      const ww = rectsF32[o + 2];
      const wh = rectsF32[o + 3];

      const sw = ww * cam.scale;
      const sh = wh * cam.scale;
      if (sw < minLabelW || sh < minLabelH) continue;

      const sx = (wx - cam.x) * cam.scale + vw * 0.5;
      const sy = (wy - cam.y) * cam.scale + vh * 0.5;
      if (sx + sw < 0 || sx > vw || sy + sh < 0 || sy > vh) continue;

      const isDir = meta.isDir[i] === 1;
      const name = meta.names[i];
      const langId = meta.langs[i];

      if (!isDir && showCode && sw >= 85 && sh >= 45 && codeBoxesDrawn < 30) {
        codeBoxesDrawn++;
        drawFileCodeWorldSpace(ovCtx, i, sx, sy, sw, sh, vw, vh);
      }

      if (showLabels && labelsDrawn < maxLabels) {
        const isSticky = !isDir && sy < 0 && sy + sh > 26;
        const headerH = isSticky ? 22 : Math.min(20, Math.max(13, sh * 0.04));
        const fontSize = sw > 140 ? 11 : 9.5;
        ovCtx.font = `${isDir ? "600 " : ""}${fontSize}px Consolas, "Cascadia Code", monospace`;

        const visibleLeft = Math.max(0, sx + 1);
        const visibleRight = Math.min(vw, sx + sw - 1);
        const visibleW = visibleRight - visibleLeft;
        const headerY = isSticky ? 0 : sy + 1;

        const padX = 5;
        const maxChars = Math.floor((visibleW - padX * 2) / (fontSize * 0.62));
        if (maxChars >= 3 && headerY >= -2 && headerY < vh - 10) {
          let label = isDir ? name : (sw > 300 ? `${meta.paths[i]} (${meta.lines[i].toLocaleString()} lines)` : name);
          if (label.length > maxChars) {
            label = label.slice(0, maxChars - 1) + "…";
          }

          const pillW = isDir ? Math.min(visibleW, ovCtx.measureText(label).width + 10) : visibleW;
          if (!isSticky && overlapsExisting(visibleLeft, headerY, visibleLeft + pillW, headerY + headerH)) {
            continue;
          }
          placedLabels.push([visibleLeft, headerY, visibleLeft + pillW, headerY + headerH]);

          if (isDir) {
            ovCtx.fillStyle = "rgba(10, 14, 21, 0.84)";
            ovCtx.fillRect(visibleLeft, headerY, pillW, headerH);
            ovCtx.fillStyle = i === selectedId ? "#ffffff" : "#cbd5e1";
          } else {
            ovCtx.fillStyle = isSticky ? "#0d1118" : "rgba(12, 16, 24, 0.92)";
            ovCtx.fillRect(visibleLeft, headerY, visibleW, headerH);
            if (isSticky) {
              ovCtx.fillStyle = "rgba(56, 189, 248, 0.28)";
              ovCtx.fillRect(visibleLeft, headerY + headerH - 1, visibleW, 1);
            }
            ovCtx.fillStyle = i === selectedId ? "#ffffff" : rgbCss(langId);
          }

          ovCtx.fillText(label, visibleLeft + padX, headerY + (isSticky ? 5 : 3));
          labelsDrawn++;
        }
      }
    }
  }

  // 
  let lastTs = performance.now();
  let fpsAccum = 0;
  let fpsFrames = 0;

  function resizeCanvases() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = viewportWrap.clientWidth;
    const h = viewportWrap.clientHeight;
    if (glCanvas.width !== Math.floor(w * dpr) || glCanvas.height !== Math.floor(h * dpr)) {
      glCanvas.width = Math.floor(w * dpr);
      glCanvas.height = Math.floor(h * dpr);
      ovCanvas.width = Math.floor(w * dpr);
      ovCanvas.height = Math.floor(h * dpr);
    }
    return { w, h, dpr };
  }

  function frame(ts) {
    const dt = Math.min(0.05, (ts - lastTs) / 1000);
    lastTs = ts;

    fpsAccum += dt;
    fpsFrames++;
    if (fpsAccum >= 0.4) {
      statFps.textContent = `${Math.round(fpsFrames / fpsAccum)} FPS`;
      fpsAccum = 0;
      fpsFrames = 0;
    }

    // Smooth exponential camera damping
    const lerp = 1 - Math.exp(-16 * dt);
    cam.x += (cam.tx - cam.x) * lerp;
    cam.y += (cam.ty - cam.y) * lerp;
    cam.scale += (cam.tScale - cam.scale) * lerp;

    const { w, h, dpr } = resizeCanvases();
    gl.viewport(0, 0, glCanvas.width, glCanvas.height);
    gl.clearColor(0.025, 0.032, 0.048, 1.0);
    gl.clear(gl.COLOR_BUFFER_BIT);

    if (nodeCount > 0) {
      gl.useProgram(prog);
      gl.uniform2f(uniforms.uCamPos, cam.x, cam.y);
      gl.uniform1f(uniforms.uScale, cam.scale * dpr);
      gl.uniform2f(uniforms.uResolution, glCanvas.width, glCanvas.height);
      gl.uniform1i(uniforms.uColorMode, colorMode);
      gl.uniform1f(uniforms.uSelectedId, selectedId);
      gl.uniform1f(uniforms.uHoveredId, hoveredId);
      gl.uniform1f(uniforms.uPresetNeon, visualPreset === "neon" ? 1.0 : 0.0);

      gl.bindVertexArray(vao);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, nodeCount);
      gl.bindVertexArray(null);
    }

    renderOverlay(w, h, dpr);

    // Update zoom indicator
    const baseScale = meta ? Math.min(w / meta.worldW, h / meta.worldH) : 0.08;
    const zoomFactor = cam.scale / Math.max(0.0001, baseScale);
    zoomBadgeEl.textContent = zoomFactor >= 100 ? `${Math.round(zoomFactor)}x` : `${zoomFactor.toFixed(1)}x`;

    requestAnimationFrame(frame);
  }

  // 
  let isDragging = false;
  let dragMoved = false;
  let dragStartX = 0;
  let dragStartY = 0;
  let camStartX = 0;
  let camStartY = 0;

  viewportWrap.addEventListener("mousedown", (e) => {
    if (e.button !== 0) return;
    isDragging = true;
    dragMoved = false;
    dragStartX = e.clientX;
    dragStartY = e.clientY;
    camStartX = cam.tx;
    camStartY = cam.ty;
    viewportWrap.classList.add("dragging");
  });

  window.addEventListener("mousemove", (e) => {
    const rect = viewportWrap.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;

    if (isDragging) {
      const dx = e.clientX - dragStartX;
      const dy = e.clientY - dragStartY;
      if (Math.abs(dx) > 3 || Math.abs(dy) > 3) dragMoved = true;
      cam.tx = camStartX - dx / cam.scale;
      cam.ty = camStartY - dy / cam.scale;
      cam.x = cam.tx;
      cam.y = cam.ty;
      return;
    }

    if (mx >= 0 && my >= 0 && mx <= rect.width && my <= rect.height && meta) {
      const [wx, wy] = screenToWorld(mx, my, rect.width, rect.height);
      const id = pickNodeAt(wx, wy);
      if (id !== hoveredId) {
        hoveredId = id;
        if (id >= 0) {
          const p = meta.paths[id] || meta.repo;
          breadcrumbsEl.textContent = `${meta.repo} / ${p}  (${meta.lines[id].toLocaleString()} lines)`;
        }
      }
    }
  });

  window.addEventListener("mouseup", (e) => {
    if (!isDragging) return;
    isDragging = false;
    viewportWrap.classList.remove("dragging");

    if (!dragMoved && meta) {
      const rect = viewportWrap.getBoundingClientRect();
      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;
      if (mx >= 0 && my >= 0 && mx <= rect.width && my <= rect.height) {
        const [wx, wy] = screenToWorld(mx, my, rect.width, rect.height);
        const id = pickNodeAt(wx, wy);
        if (id >= 0) selectNode(id, true);
      }
    }
  });

  viewportWrap.addEventListener("dblclick", (e) => {
    if (!meta) return;
    const rect = viewportWrap.getBoundingClientRect();
    const [wx, wy] = screenToWorld(e.clientX - rect.left, e.clientY - rect.top, rect.width, rect.height);
    const id = pickNodeAt(wx, wy);
    if (id >= 0) {
      selectNode(id, true);
      flyToNode(id);
    }
  });

  viewportWrap.addEventListener("wheel", (e) => {
    e.preventDefault();
    if (!meta) return;
    const rect = viewportWrap.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;

    // Anchor against target camera so rapid wheel steps stay locked on cursor
    const wx = (mx - rect.width * 0.5) / cam.tScale + cam.tx;
    const wy = (my - rect.height * 0.5) / cam.tScale + cam.ty;
    const factor = Math.exp(-e.deltaY * 0.0018);
    const nextScale = Math.max(cam.minScale, Math.min(cam.maxScale, cam.tScale * factor));

    cam.tScale = nextScale;
    cam.tx = wx - (mx - rect.width * 0.5) / nextScale;
    cam.ty = wy - (my - rect.height * 0.5) / nextScale;
  }, { passive: false });

  // 
  function selectNode(id, pushHistory = true) {
    if (!meta || id < 0 || id >= nodeCount) return;
    selectedId = id;

    if (pushHistory && historyStack[historyPtr] !== id) {
      historyStack.splice(historyPtr + 1);
      historyStack.push(id);
      if (historyStack.length > 80) historyStack.shift();
      historyPtr = historyStack.length - 1;
      renderHistory();
    }

    updateInspector(id);
  }

  function updateInspector(id) {
    inspEmpty.classList.add("hidden");
    inspContent.classList.remove("hidden");

    const isDir = meta.isDir[id] === 1;
    const langId = meta.langs[id];
    const langName = isDir ? "DIR" : (meta.palette[langId]?.name || "File");

    inspBadge.textContent = langName;
    inspBadge.style.color = isDir ? "#e2e8f0" : rgbCss(langId);
    inspName.textContent = meta.names[id];
    inspPath.textContent = meta.paths[id] || meta.repo;

    inspLines.textContent = meta.lines[id].toLocaleString();
    inspSize.textContent = fmtBytes(meta.sizes[id]);
    const pct = meta.totalLines > 0 ? ((meta.lines[id] / meta.totalLines) * 100).toFixed(2) : "0";
    inspShare.textContent = `${pct}%`;

    const isBm = bookmarks.some((b) => b.path === meta.paths[id]);
    document.getElementById("insp-bookmark").textContent = isBm ? "★ Bookmarked" : "☆ Bookmark";

    if (isDir) {
      inspChildrenWrap.classList.remove("hidden");
      inspCodeWrap.classList.add("hidden");
      const kids = (childrenMap.get(id) || []).slice(0, 60);
      inspChildrenEl.innerHTML = "";
      for (const cid of kids) {
        inspChildrenEl.appendChild(createNodeListItem(cid));
      }
    } else {
      inspChildrenWrap.classList.add("hidden");
      inspCodeWrap.classList.remove("hidden");
      inspCodeEl.textContent = "Loading source code...";
      fetch(`/api/repo/${encodeURIComponent(currentRepo)}/file?path=${encodeURIComponent(meta.paths[id])}&limit=300`)
        .then((r) => r.json())
        .then((d) => {
          if (selectedId !== id) return;
          if (d.lines) {
            inspCodeEl.textContent = d.lines.map((l, idx) => `${String(idx + 1).padStart(4, " ")} │ ${l}`).join("\n");
          } else {
            inspCodeEl.textContent = d.error || "Unable to read file.";
          }
        })
        .catch(() => (inspCodeEl.textContent = "Failed to load file."));
    }
  }

  const DIR_ICON_SVG = `<svg class="dir-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"><path d="M2 4.2A1.2 1.2 0 013.2 3h2.9l1.4 1.5h5.3A1.2 1.2 0 0114 5.7v6.1a1.2 1.2 0 01-1.2 1.2H3.2A1.2 1.2 0 012 11.8V4.2z"/></svg>`;

  function createNodeListItem(id) {
    const el = document.createElement("div");
    el.className = "list-item";
    const isDir = meta.isDir[id] === 1;
    const color = isDir ? "#94a3b8" : rgbCss(meta.langs[id]);
    const iconHtml = isDir ? DIR_ICON_SVG : `<span class="dot-color" style="background:${color}"></span>`;
    el.innerHTML = `
      <div class="list-item-top">
        <span class="list-item-name">
          ${iconHtml}
          ${escapeHtml(meta.names[id])}
        </span>
        <span class="list-item-lines">${fmtNum(meta.lines[id])}</span>
      </div>
      <div class="list-item-path">${escapeHtml(meta.paths[id] || meta.repo)}</div>
    `;
    el.addEventListener("click", () => {
      selectNode(id, true);
      flyToNode(id);
    });
    return el;
  }

  function escapeHtml(s) {
    return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  function renderHistory() {
    historyListEl.innerHTML = "";
    for (let i = historyStack.length - 1; i >= 0; i--) {
      historyListEl.appendChild(createNodeListItem(historyStack[i]));
    }
  }

  function loadBookmarks() {
    try {
      bookmarks = JSON.parse(localStorage.getItem(`hyperscope_bm_${currentRepo}`) || "[]");
    } catch {
      bookmarks = [];
    }
    renderBookmarks();
  }

  function saveBookmarks() {
    localStorage.setItem(`hyperscope_bm_${currentRepo}`, JSON.stringify(bookmarks));
    renderBookmarks();
  }

  function renderBookmarks() {
    bookmarksListEl.innerHTML = "";
    if (!meta || bookmarks.length === 0) {
      bookmarksListEl.innerHTML = `<div class="empty-state">No bookmarks yet.<br/>Select a file and click ☆ Bookmark.</div>`;
      return;
    }
    for (const bm of bookmarks) {
      const id = meta.paths.indexOf(bm.path);
      if (id >= 0) bookmarksListEl.appendChild(createNodeListItem(id));
    }
  }

  // 
  function updateSearchHighlights(matchIds) {
    if (!searchHighlightBuf) return;
    if (!matchIds) {
      searchHighlightBuf.fill(0);
    } else {
      searchHighlightBuf.fill(-1);
      for (const id of matchIds) {
        searchHighlightBuf[id] = 1;
      }
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, hlBuf);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, searchHighlightBuf);
  }

  let searchTimer = null;
  function runSearch() {
    const q = searchInput.value.trim().toLowerCase();
    searchClear.classList.toggle("hidden", !q);

    if (!meta) return;
    if (!q) {
      searchMatchSet = null;
      updateSearchHighlights(null);
      searchMeta.textContent = `Showing top largest files (${meta.fileCount.toLocaleString()} total)`;
      renderDefaultTopFiles();
      return;
    }

    const terms = q.split(/\s+/).filter(Boolean);
    const matches = [];
    for (let i = 1; i < nodeCount; i++) {
      const p = meta.paths[i].toLowerCase();
      let ok = true;
      for (let t = 0; t < terms.length; t++) {
        if (!p.includes(terms[t])) {
          ok = false;
          break;
        }
      }
      if (ok) matches.push(i);
    }

    matches.sort((a, b) => meta.lines[b] - meta.lines[a]);
    searchMatchSet = new Set(matches);
    updateSearchHighlights(matches);

    searchMeta.textContent = `${matches.length.toLocaleString()} matches found`;
    searchResultsEl.innerHTML = "";
    const limit = Math.min(matches.length, 150);
    for (let i = 0; i < limit; i++) {
      searchResultsEl.appendChild(createNodeListItem(matches[i]));
    }
  }

  function renderDefaultTopFiles() {
    if (!meta) return;
    const files = [];
    for (let i = 1; i < nodeCount; i++) {
      if (meta.isDir[i] === 0) files.push(i);
    }
    files.sort((a, b) => meta.lines[b] - meta.lines[a]);
    searchResultsEl.innerHTML = "";
    for (let i = 0; i < Math.min(80, files.length); i++) {
      searchResultsEl.appendChild(createNodeListItem(files[i]));
    }
  }

  searchInput.addEventListener("input", () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(runSearch, 90);
  });

  searchClear.addEventListener("click", () => {
    searchInput.value = "";
    runSearch();
  });

  // 
  async function loadRepo(name) {
    loadingOverlay.classList.remove("hidden");
    loadingText.textContent = `Loading ${name} GPU layout & metadata...`;

    try {
      const [metaRes, binRes] = await Promise.all([
        fetch(`/api/repo/${encodeURIComponent(name)}/meta`),
        fetch(`/api/repo/${encodeURIComponent(name)}/layout`),
      ]);
      if (!metaRes.ok || !binRes.ok) throw new Error("Failed to load repository data");

      const [metaJson, binBuf] = await Promise.all([metaRes.json(), binRes.arrayBuffer()]);
      currentRepo = name;
      meta = metaJson;
      nodeCount = meta.nodeCount;
      rectsF32 = new Float32Array(binBuf);
      flagsU32 = new Uint32Array(binBuf);

      // Build parent -> children map for fast Inspector navigation
      childrenMap = new Map();
      for (let i = 1; i < nodeCount; i++) {
        const pid = meta.parents[i];
        let arr = childrenMap.get(pid);
        if (!arr) {
          arr = [];
          childrenMap.set(pid, arr);
        }
        arr.push(i);
      }

      // Upload instance buffer directly to GPU VRAM
      gl.bindBuffer(gl.ARRAY_BUFFER, instBuf);
      gl.bufferData(gl.ARRAY_BUFFER, binBuf, gl.STATIC_DRAW);

      searchHighlightBuf = new Float32Array(nodeCount);
      gl.bindBuffer(gl.ARRAY_BUFFER, hlBuf);
      gl.bufferData(gl.ARRAY_BUFFER, searchHighlightBuf, gl.DYNAMIC_DRAW);

      statNodes.textContent = `${meta.fileCount.toLocaleString()} files`;
      statLines.textContent = `${fmtNum(meta.totalLines)} lines`;

      // Render legend
      legendBarEl.innerHTML = "";
      const topLangs = Object.entries(meta.langTotals || {})
        .sort((a, b) => b[1] - a[1])
        .slice(0, 7);
      for (const [lidStr, lines] of topLangs) {
        const lid = Number(lidStr);
        const info = meta.palette[lid];
        if (!info) continue;
        const pct = ((lines / Math.max(1, meta.totalLines)) * 100).toFixed(0);
        const item = document.createElement("span");
        item.className = "legend-item";
        item.innerHTML = `<span class="legend-swatch" style="background:${rgbCss(lid)}"></span>${info.name} ${pct}%`;
        legendBarEl.appendChild(item);
      }

      fileCache.clear();
      hoveredId = -1;
      selectedId = -1;
      historyStack.length = 0;
      historyPtr = -1;
      searchInput.value = "";
      loadBookmarks();
      resetCamera(true);
      runSearch();
    } catch (e) {
      alert("Error loading repo: " + e.message);
    } finally {
      loadingOverlay.classList.add("hidden");
    }
  }

  async function initRepos() {
    const res = await fetch("/api/repos");
    const data = await res.json();
    repoSelect.innerHTML = "";
    if (!data.repos || data.repos.length === 0) {
      const opt = document.createElement("option");
      opt.textContent = "(No indexed repos)";
      repoSelect.appendChild(opt);
      return;
    }
    for (const r of data.repos) {
      const opt = document.createElement("option");
      opt.value = r.name;
      opt.textContent = `${r.name} (${fmtNum(r.totalLines)} lines)`;
      repoSelect.appendChild(opt);
    }
    await loadRepo(data.repos[0].name);
  }

  // 
  repoSelect.addEventListener("change", () => {
    if (repoSelect.value) loadRepo(repoSelect.value);
  });

  presetSelect.addEventListener("change", () => {
    visualPreset = presetSelect.value;
  });

  document.getElementById("btn-reset").addEventListener("click", () => resetCamera(false));
  document.getElementById("btn-zoom-in").addEventListener("click", () => {
    cam.tScale = Math.min(cam.maxScale, cam.tScale * 1.7);
  });
  document.getElementById("btn-zoom-out").addEventListener("click", () => {
    cam.tScale = Math.max(cam.minScale, cam.tScale / 1.7);
  });

  document.getElementById("btn-back").addEventListener("click", () => {
    if (historyPtr > 0) {
      historyPtr--;
      const id = historyStack[historyPtr];
      selectNode(id, false);
      flyToNode(id);
    }
  });

  document.getElementById("btn-fwd").addEventListener("click", () => {
    if (historyPtr < historyStack.length - 1) {
      historyPtr++;
      const id = historyStack[historyPtr];
      selectNode(id, false);
      flyToNode(id);
    }
  });

  const btnCode = document.getElementById("btn-toggle-code");
  btnCode.addEventListener("click", () => {
    showCode = !showCode;
    btnCode.classList.toggle("active", showCode);
  });

  const btnLabels = document.getElementById("btn-toggle-labels");
  btnLabels.addEventListener("click", () => {
    showLabels = !showLabels;
    btnLabels.classList.toggle("active", showLabels);
  });

  const COLOR_MODE_LABELS = ["Lang", "Depth", "Heat"];
  const btnColor = document.getElementById("btn-color-mode");
  btnColor.addEventListener("click", () => {
    colorMode = (colorMode + 1) % 3;
    btnColor.textContent = COLOR_MODE_LABELS[colorMode];
    btnColor.classList.toggle("active", colorMode !== 0);
  });

  // Sidebar tabs
  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
      document.querySelectorAll(".tab-pane").forEach((p) => p.classList.remove("active"));
      btn.classList.add("active");
      document.getElementById(`tab-${btn.dataset.tab}`).classList.add("active");
    });
  });

  // Inspector actions
  document.getElementById("insp-fly").addEventListener("click", () => flyToNode(selectedId));
  document.getElementById("insp-parent").addEventListener("click", () => {
    if (meta && selectedId > 0) {
      const pid = meta.parents[selectedId];
      if (pid >= 0) {
        selectNode(pid, true);
        flyToNode(pid);
      }
    }
  });
  document.getElementById("insp-bookmark").addEventListener("click", () => {
    if (!meta || selectedId < 0) return;
    const p = meta.paths[selectedId];
    const idx = bookmarks.findIndex((b) => b.path === p);
    if (idx >= 0) bookmarks.splice(idx, 1);
    else bookmarks.push({ path: p, name: meta.names[selectedId] });
    saveBookmarks();
    updateInspector(selectedId);
  });

  // Keyboard shortcuts
  window.addEventListener("keydown", (e) => {
    if (document.activeElement.tagName === "INPUT") return;
    if (e.key === "r" || e.key === "R" || e.key === "Home") resetCamera(false);
    if (e.key === "/" || (e.ctrlKey && e.key.toLowerCase() === "f")) {
      e.preventDefault();
      document.querySelector('.tab-btn[data-tab="search"]').click();
      searchInput.focus();
    }
  });

  // Index Folder Modal
  const modal = document.getElementById("index-modal");
  const idxPath = document.getElementById("idx-path");
  const idxName = document.getElementById("idx-name");
  const idxStatus = document.getElementById("idx-status");

  document.getElementById("btn-open-index").addEventListener("click", () => {
    idxStatus.textContent = "";
    modal.classList.remove("hidden");
    idxPath.focus();
  });
  document.getElementById("modal-close").addEventListener("click", () => modal.classList.add("hidden"));
  document.getElementById("idx-cancel").addEventListener("click", () => modal.classList.add("hidden"));

  document.getElementById("idx-start").addEventListener("click", async () => {
    const sourceDir = idxPath.value.trim();
    const name = idxName.value.trim();
    if (!sourceDir) return;
    idxStatus.textContent = "Starting indexer...";
    const res = await fetch("/api/index", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceDir, name }),
    });
    const data = await res.json();
    if (!res.ok) {
      idxStatus.textContent = "Error: " + (data.error || "Unknown error");
      return;
    }

    // Poll until done
    const poll = setInterval(async () => {
      const r = await fetch("/api/repos");
      const st = await r.json();
      if (st.indexing) {
        idxStatus.textContent = st.indexing.log || "Indexing...";
        if (st.indexing.status === "done") {
          clearInterval(poll);
          await initRepos();
          repoSelect.value = st.indexing.repo;
          await loadRepo(st.indexing.repo);
          modal.classList.add("hidden");
        } else if (st.indexing.status === "error") {
          clearInterval(poll);
          idxStatus.textContent += "\nFailed!";
        }
      }
    }, 800);
  });

  // Start!
  initRepos();
  requestAnimationFrame(frame);
})();
