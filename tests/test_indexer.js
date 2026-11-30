const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { WORLD_W, WORLD_H, scanRepo, layoutTree, exportIndex } = require("../indexer");

function createSampleRepo(root) {
  fs.mkdirSync(path.join(root, "src", "core"), { recursive: true });
  fs.mkdirSync(path.join(root, "src", "web"), { recursive: true });
  fs.mkdirSync(path.join(root, ".git"), { recursive: true });
  fs.mkdirSync(path.join(root, "node_modules", "pkg"), { recursive: true });

  const ccLines = Array.from({ length: 120 }, (_, i) => `int x${i} = ${i};`).join("\n") + "\n";
  fs.writeFileSync(path.join(root, "src", "core", "engine.cc"), ccLines, "utf8");
  fs.writeFileSync(path.join(root, "src", "core", "engine.h"), "#pragma once\nclass Engine {};\n", "utf8");
  fs.writeFileSync(path.join(root, "src", "web", "app.js"), "export const version = 1;\nconsole.log(version);\n", "utf8");

  // Binary file and ignored directories should be skipped
  fs.writeFileSync(path.join(root, "src", "web", "logo.png"), Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(128)]));
  fs.writeFileSync(path.join(root, ".git", "HEAD"), "ref: refs/heads/main\n", "utf8");
  fs.writeFileSync(path.join(root, "node_modules", "pkg", "index.js"), "module.exports = {};\n", "utf8");
}

test("HyperScope Node.js indexer", async (t) => {
  await t.test("filters binary files and ignored directories", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hs-idx-"));
    try {
      createSampleRepo(tmp);
      const root = scanRepo(tmp, "sample");
      const ordered = layoutTree(root);

      const filePaths = new Set(ordered.filter((n) => !n.isDir).map((n) => n.relPath));
      assert.deepEqual(filePaths, new Set(["src/core/engine.cc", "src/core/engine.h", "src/web/app.js"]));
      assert.equal(root.lines, 121 + 3 + 3);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  await t.test("enforces squarified treemap bounds and BFS parent ordering", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hs-idx-"));
    try {
      createSampleRepo(tmp);
      const root = scanRepo(tmp, "sample");
      const ordered = layoutTree(root);

      assert.equal(ordered[0].id, 0);
      assert.equal(ordered[0].w, WORLD_W);
      assert.equal(ordered[0].h, WORLD_H);

      for (let i = 1; i < ordered.length; i++) {
        const node = ordered[i];
        const parent = ordered[node.parentId];
        assert.ok(parent.id < node.id, "Parent must precede child in BFS order");
        assert.ok(node.w >= 0 && node.h >= 0);
        assert.ok(node.x >= parent.x - 1e-3);
        assert.ok(node.y >= parent.y - 1e-3);
        assert.ok(node.x + node.w <= parent.x + parent.w + 1e-3);
        assert.ok(node.y + node.h <= parent.y + parent.h + 1e-3);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  await t.test("exports valid 32-byte/node layout.bin matching meta.json", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hs-idx-"));
    try {
      const srcDir = path.join(tmp, "repo");
      const outDir = path.join(tmp, "out");
      fs.mkdirSync(srcDir);
      createSampleRepo(srcDir);

      const root = scanRepo(srcDir, "sample");
      const ordered = layoutTree(root);
      exportIndex(ordered, srcDir, outDir, "sample");

      const raw = fs.readFileSync(path.join(outDir, "layout.bin"));
      const meta = JSON.parse(fs.readFileSync(path.join(outDir, "meta.json"), "utf8"));

      assert.equal(raw.length, meta.nodeCount * 32);
      assert.equal(meta.fileCount, 3);

      for (let i = 0; i < meta.nodeCount; i++) {
        const off = i * 32;
        const w = raw.readFloatLE(off + 8);
        const h = raw.readFloatLE(off + 12);
        const flags = raw.readUInt32LE(off + 28);
        assert.equal(flags & 1, meta.isDir[i]);
        assert.equal((flags >> 1) & 0xf, meta.langs[i]);
        assert.equal((flags >> 5) & 0x1f, meta.depths[i]);
        assert.ok(w >= 0 && h >= 0);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
