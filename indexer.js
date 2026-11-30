#!/usr/bin/env node
/**
 * Squarified treemap indexer for HyperScope (pure Node.js, zero dependencies).
 * Scans a source tree and emits a GPU-ready binary layout (layout.bin)
 * plus columnar metadata (meta.json).
 */

const fs = require("fs");
const path = require("path");

const SKIP_DIRS = new Set([
  ".git", ".hg", ".svn", "node_modules", "__pycache__", ".venv", "venv",
  "out", "build", "dist", "target", ".cache", ".idea", ".vscode",
  "third_party_build", ".cipd", ".gclient_entries",
]);

const BINARY_EXTS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".bmp", ".ico", ".webp", ".tiff", ".psd",
  ".mp3", ".mp4", ".wav", ".ogg", ".webm", ".avi", ".mov", ".flac",
  ".zip", ".tar", ".gz", ".bz2", ".xz", ".7z", ".rar", ".jar", ".war",
  ".exe", ".dll", ".so", ".dylib", ".a", ".lib", ".o", ".obj", ".pdb",
  ".wasm", ".bin", ".dat", ".pak", ".icns", ".ttf", ".otf", ".woff", ".woff2",
  ".pdf", ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx", ".class", ".pyc",
  ".sqlite", ".db", ".cur", ".ani", ".swf", ".fla", ".eot", ".dex",
]);

const LANG_PALETTE = [
  { name: "Other",      rgb: [0.45, 0.52, 0.62] }, // 0: slate
  { name: "C++",        rgb: [0.22, 0.78, 0.94] }, // 1: cyan
  { name: "Header",     rgb: [0.38, 0.88, 0.98] }, // 2: ice cyan
  { name: "JS/TS",      rgb: [0.92, 0.45, 0.72] }, // 3: magenta
  { name: "Python/GN",  rgb: [0.96, 0.74, 0.25] }, // 4: amber
  { name: "Web/IDL",    rgb: [0.28, 0.86, 0.62] }, // 5: emerald
  { name: "Rust/Go",    rgb: [0.98, 0.56, 0.28] }, // 6: coral
  { name: "Torque/Asm", rgb: [0.64, 0.88, 0.30] }, // 7: lime
  { name: "Data/Doc",   rgb: [0.66, 0.54, 0.96] }, // 8: violet
  { name: "Java/ObjC",  rgb: [0.94, 0.42, 0.48] }, // 9: rose
];

const EXT_TO_LANG = {
  ".cc": 1, ".cpp": 1, ".cxx": 1, ".c": 1, ".cu": 1,
  ".h": 2, ".hpp": 2, ".hh": 2, ".hxx": 2, ".inc": 2, ".inl": 2, ".def": 2,
  ".js": 3, ".mjs": 3, ".cjs": 3, ".ts": 3, ".tsx": 3, ".jsx": 3,
  ".py": 4, ".pyi": 4, ".gn": 4, ".gni": 4, ".bzl": 4, ".star": 4, ".gyp": 4, ".gypi": 4, ".sh": 4, ".bash": 4, ".ps1": 4, ".bat": 4,
  ".html": 5, ".htm": 5, ".css": 5, ".scss": 5, ".less": 5, ".svg": 5, ".idl": 5, ".webidl": 5, ".mojom": 5, ".vue": 5,
  ".rs": 6, ".go": 6, ".swift": 6, ".zig": 6,
  ".tq": 7, ".s": 7, ".asm": 7, ".wat": 7, ".wast": 7, ".proto": 7, ".glsl": 7, ".wgsl": 7, ".hlsl": 7,
  ".json": 8, ".xml": 8, ".yaml": 8, ".yml": 8, ".toml": 8, ".md": 8, ".txt": 8, ".rst": 8, ".ini": 8, ".cfg": 8, ".cmake": 8,
  ".java": 9, ".kt": 9, ".m": 9, ".mm": 9, ".cs": 9,
};

const WORLD_W = 16000.0;
const WORLD_H = 10000.0;

// Shared read buffer to avoid per-file allocations while counting lines
const READ_BUF = Buffer.allocUnsafe(65536);

function countLinesFast(filepath, size) {
  if (size === 0) return 1;
  if (size > 15 * 1024 * 1024) {
    return Math.max(1, Math.floor(size / 42));
  }
  let fd = -1;
  try {
    fd = fs.openSync(filepath, "r");
    let lines = 0;
    let bytesRead;
    while ((bytesRead = fs.readSync(fd, READ_BUF, 0, READ_BUF.length, null)) > 0) {
      let idx = -1;
      while ((idx = READ_BUF.indexOf(10, idx + 1)) !== -1 && idx < bytesRead) {
        lines++;
      }
    }
    return Math.max(1, lines + 1);
  } catch {
    return 1;
  } finally {
    if (fd !== -1) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function createNode(name, relPath, isDir, depth) {
  return {
    id: -1,
    name,
    relPath,
    parentId: -1,
    isDir,
    depth,
    lines: 0,
    size: 0,
    lang: 0,
    children: isDir ? [] : null,
    x: 0.0,
    y: 0.0,
    w: 0.0,
    h: 0.0,
  };
}

function scanRepo(rootDir, repoName, onProgress) {
  const t0 = performance.now();
  const root = createNode(repoName, "", true, 0);
  let totalFiles = 0;

  const stack = [[rootDir, root]];
  while (stack.length > 0) {
    const [curPath, curNode] = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(curPath, { withFileTypes: true });
    } catch {
      continue;
    }

    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      const name = entry.name;
      if (entry.isSymbolicLink()) continue;

      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(name) || (name.startsWith(".") && name !== ".github")) continue;
        const rel = curNode.relPath ? `${curNode.relPath}/${name}` : name;
        const child = createNode(name, rel, true, curNode.depth + 1);
        curNode.children.push(child);
        stack.push([path.join(curPath, name), child]);
      } else if (entry.isFile()) {
        const ext = path.extname(name).toLowerCase();
        if (BINARY_EXTS.has(ext)) continue;
        const fullPath = path.join(curPath, name);
        let size = 0;
        try {
          size = fs.statSync(fullPath).size;
        } catch {
          continue;
        }
        const lines = countLinesFast(fullPath, size);
        const rel = curNode.relPath ? `${curNode.relPath}/${name}` : name;
        const child = createNode(name, rel, false, curNode.depth + 1);
        child.size = size;
        child.lines = lines;
        child.lang = EXT_TO_LANG[ext] || 0;
        curNode.children.push(child);
        totalFiles++;
        if (onProgress && totalFiles % 10000 === 0) {
          onProgress(`  scanned ${totalFiles.toLocaleString()} files...`);
        }
      }
    }
  }

  // Post-order aggregation & pruning empty directories
  const postOrder = [];
  const visitStack = [root];
  while (visitStack.length > 0) {
    const n = visitStack.pop();
    postOrder.push(n);
    if (n.isDir && n.children) {
      for (let i = 0; i < n.children.length; i++) {
        visitStack.push(n.children[i]);
      }
    }
  }

  for (let i = postOrder.length - 1; i >= 0; i--) {
    const n = postOrder[i];
    if (!n.isDir) continue;
    const nonEmpty = n.children.filter((c) => c.lines > 0);
    n.children = nonEmpty;
    if (nonEmpty.length === 0) continue;

    let totalL = 0;
    let totalS = 0;
    const langCounts = new Int32Array(LANG_PALETTE.length);
    for (let j = 0; j < nonEmpty.length; j++) {
      const c = nonEmpty[j];
      totalL += c.lines;
      totalS += c.size;
      langCounts[c.lang] += c.lines;
    }
    n.lines = totalL;
    n.size = totalS;

    let bestLang = 0;
    let bestCount = -1;
    for (let k = 0; k < langCounts.length; k++) {
      if (langCounts[k] > bestCount) {
        bestCount = langCounts[k];
        bestLang = k;
      }
    }
    n.lang = bestLang;
    nonEmpty.sort((a, b) => b.lines - a.lines);
  }

  const dt = (performance.now() - t0) / 1000;
  if (onProgress) {
    onProgress(`Scanned ${totalFiles.toLocaleString()} files, ${root.lines.toLocaleString()} lines in ${dt.toFixed(2)}s`);
  }
  return root;
}

function worstAspect(rowAreas, sideLen) {
  if (rowAreas.length === 0 || sideLen <= 0) return Infinity;
  let sum = 0;
  for (let i = 0; i < rowAreas.length; i++) sum += rowAreas[i];
  if (sum <= 0) return Infinity;
  const s2 = sum * sum;
  const w2 = sideLen * sideLen;
  const rmax = rowAreas[0];
  const rmin = rowAreas[rowAreas.length - 1];
  if (rmin <= 0) return Infinity;
  return Math.max((w2 * rmax) / s2, s2 / (w2 * rmin));
}

function squarifyChildren(children, rx, ry, rw, rh) {
  if (!children || children.length === 0 || rw <= 0 || rh <= 0) return;
  let totalVal = 0;
  for (let i = 0; i < children.length; i++) totalVal += children[i].lines;
  if (totalVal <= 0) return;

  const scale = (rw * rh) / totalVal;
  const areas = children.map((c) => c.lines * scale);

  let x = rx;
  let y = ry;
  let w = rw;
  let h = rh;
  let i = 0;
  const n = children.length;

  while (i < n) {
    if (w <= 1e-6 || h <= 1e-6) {
      for (let k = i; k < n; k++) {
        const c = children[k];
        c.x = x; c.y = y; c.w = 0; c.h = 0;
      }
      break;
    }

    const horizontalStrip = w >= h;
    const side = horizontalStrip ? h : w;

    const rowIndices = [i];
    const rowAreas = [areas[i]];
    let curWorst = worstAspect(rowAreas, side);
    i++;

    while (i < n) {
      const a = areas[i];
      rowAreas.push(a);
      const newWorst = worstAspect(rowAreas, side);
      if (newWorst <= curWorst) {
        rowIndices.push(i);
        curWorst = newWorst;
        i++;
      } else {
        rowAreas.pop();
        break;
      }
    }

    let rowSum = 0;
    for (let k = 0; k < rowAreas.length; k++) rowSum += rowAreas[k];

    if (horizontalStrip) {
      const stripW = side > 0 ? rowSum / side : 0;
      let cy = y;
      for (let k = 0; k < rowIndices.length; k++) {
        const ch = stripW > 0 ? rowAreas[k] / stripW : 0;
        const c = children[rowIndices[k]];
        c.x = x; c.y = cy; c.w = stripW; c.h = ch;
        cy += ch;
      }
      x += stripW;
      w = Math.max(0, w - stripW);
    } else {
      const stripH = side > 0 ? rowSum / side : 0;
      let cx = x;
      for (let k = 0; k < rowIndices.length; k++) {
        const cw = stripH > 0 ? rowAreas[k] / stripH : 0;
        const c = children[rowIndices[k]];
        c.x = cx; c.y = y; c.w = cw; c.h = stripH;
        cx += cw;
      }
      y += stripH;
      h = Math.max(0, h - stripH);
    }
  }
}

function layoutTree(root, onProgress) {
  const t0 = performance.now();
  root.x = 0.0;
  root.y = 0.0;
  root.w = WORLD_W;
  root.h = WORLD_H;

  const queue = [root];
  const ordered = [];
  let idx = 0;

  while (idx < queue.length) {
    const node = queue[idx++];
    node.id = ordered.length;
    ordered.push(node);

    if (node.isDir && node.children && node.children.length > 0) {
      const padX = Math.min(node.w * 0.012, Math.max(0.35, node.w * 0.004));
      const padY = Math.min(node.h * 0.012, Math.max(0.35, node.h * 0.004));
      const headerH = Math.min(node.h * 0.06, Math.max(padY * 2.2, Math.min(node.w, node.h) * 0.025));
      let ix = node.x + padX;
      let iy = node.y + headerH;
      let iw = Math.max(0, node.w - padX * 2.0);
      let ih = Math.max(0, node.h - headerH - padY);
      if (iw <= 0 || ih <= 0) {
        ix = node.x; iy = node.y; iw = node.w; ih = node.h;
      }

      squarifyChildren(node.children, ix, iy, iw, ih);
      for (let k = 0; k < node.children.length; k++) {
        const c = node.children[k];
        c.parentId = node.id;
        queue.push(c);
      }
    }
  }

  const dt = (performance.now() - t0) / 1000;
  if (onProgress) {
    onProgress(`Laid out ${ordered.length.toLocaleString()} nodes in ${dt.toFixed(2)}s`);
  }
  return ordered;
}

function exportIndex(ordered, rootDir, outDir, repoName, onProgress) {
  const t0 = performance.now();
  fs.mkdirSync(outDir, { recursive: true });

  const buf = Buffer.allocUnsafe(ordered.length * 32);
  const langTotals = {};
  let fileCount = 0;
  let dirCount = 0;

  const names = new Array(ordered.length);
  const paths = new Array(ordered.length);
  const parents = new Array(ordered.length);
  const lines = new Array(ordered.length);
  const sizes = new Array(ordered.length);
  const langs = new Array(ordered.length);
  const isDir = new Array(ordered.length);
  const depths = new Array(ordered.length);

  for (let i = 0; i < ordered.length; i++) {
    const n = ordered[i];
    const [r, g, b] = LANG_PALETTE[n.lang].rgb;
    if (n.isDir) {
      dirCount++;
    } else {
      fileCount++;
      langTotals[n.lang] = (langTotals[n.lang] || 0) + n.lines;
    }

    const flags = ((n.isDir ? 1 : 0) | ((n.lang & 0xF) << 1) | ((Math.min(n.depth, 31) & 0x1F) << 5)) >>> 0;
    const off = i * 32;
    buf.writeFloatLE(n.x, off);
    buf.writeFloatLE(n.y, off + 4);
    buf.writeFloatLE(n.w, off + 8);
    buf.writeFloatLE(n.h, off + 12);
    buf.writeFloatLE(r, off + 16);
    buf.writeFloatLE(g, off + 20);
    buf.writeFloatLE(b, off + 24);
    buf.writeUInt32LE(flags, off + 28);

    names[i] = n.name;
    paths[i] = n.relPath;
    parents[i] = n.parentId;
    lines[i] = n.lines;
    sizes[i] = n.size;
    langs[i] = n.lang;
    isDir[i] = n.isDir ? 1 : 0;
    depths[i] = n.depth;
  }

  fs.writeFileSync(path.join(outDir, "layout.bin"), buf);

  const meta = {
    repo: repoName,
    rootPath: path.resolve(rootDir),
    worldW: WORLD_W,
    worldH: WORLD_H,
    nodeCount: ordered.length,
    fileCount,
    dirCount,
    totalLines: ordered.length > 0 ? ordered[0].lines : 0,
    totalBytes: ordered.length > 0 ? ordered[0].size : 0,
    palette: LANG_PALETTE,
    langTotals,
    names,
    paths,
    parents,
    lines,
    sizes,
    langs,
    isDir,
    depths,
  };

  fs.writeFileSync(path.join(outDir, "meta.json"), JSON.stringify(meta), "utf8");

  const dt = (performance.now() - t0) / 1000;
  if (onProgress) {
    onProgress(`Exported layout.bin (${(buf.length / 1024 / 1024).toFixed(2)} MB) & meta.json in ${dt.toFixed(2)}s`);
  }
  return meta;
}

function indexRepository(sourceDir, options = {}) {
  const absSrc = path.resolve(sourceDir);
  if (!fs.existsSync(absSrc) || !fs.statSync(absSrc).isDirectory()) {
    throw new Error(`Directory not found: ${absSrc}`);
  }
  const repoName = (options.name || path.basename(absSrc)).replace(/[^a-zA-Z0-9._-]/g, "_");
  const outRoot = options.outDir || path.join(__dirname, "data");
  const outDir = path.join(outRoot, repoName);
  const log = options.onProgress || ((msg) => console.log(msg));

  log(`=== Indexing '${repoName}' from ${absSrc} ===`);
  const root = scanRepo(absSrc, repoName, log);
  const ordered = layoutTree(root, log);
  const meta = exportIndex(ordered, absSrc, outDir, repoName, log);
  log(`=== Done! Ready in ${outDir} ===`);
  return { repoName, outDir, meta };
}

function parseCliArgs(argv) {
  let sourceDir = null;
  let name = null;
  let outDir = path.join(__dirname, "data");

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--name" && argv[i + 1]) {
      name = argv[++i];
    } else if (a === "--out" && argv[i + 1]) {
      outDir = argv[++i];
    } else if (!a.startsWith("-") && !sourceDir) {
      sourceDir = a;
    }
  }
  return { sourceDir, name, outDir };
}

if (require.main === module) {
  const { sourceDir, name, outDir } = parseCliArgs(process.argv.slice(2));
  if (!sourceDir) {
    console.error("Usage: node indexer.js <source_dir> [--name <repo_name>] [--out <data_dir>]");
    process.exit(1);
  }
  try {
    indexRepository(sourceDir, { name, outDir });
  } catch (e) {
    console.error(`Error: ${e.message}`);
    process.exit(1);
  }
}

module.exports = {
  WORLD_W,
  WORLD_H,
  LANG_PALETTE,
  scanRepo,
  layoutTree,
  exportIndex,
  indexRepository,
};
