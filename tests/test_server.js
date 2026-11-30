const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { indexRepository } = require("../indexer");
const { createAppServer } = require("../server");

function createFixture() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hyperscope-test-"));
  const repoDir = path.join(tmpDir, "repo");
  const dataDir = path.join(tmpDir, "data");
  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });

  fs.writeFileSync(
    path.join(repoDir, "src", "main.cc"),
    ["#include <iostream>", "int main() {", '  std::cout << "ok";', "  return 0;", "}"].join("\n"),
    "utf8"
  );
  fs.writeFileSync(path.join(tmpDir, "secret.txt"), "top-secret", "utf8");

  indexRepository(repoDir, { name: "demo", outDir: dataDir, onProgress: () => {} });

  return { tmpDir, repoDir, dataDir };
}

test("HyperScope HTTP API & security checks", async (t) => {
  const { tmpDir, repoDir, dataDir } = createFixture();
  const server = createAppServer({ dataDir });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  await t.test("serves frontend HTML", async () => {
    const res = await fetch(`${baseUrl}/`);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /HyperScope/);
  });

  await t.test("lists indexed repositories", async () => {
    const res = await fetch(`${baseUrl}/api/repos`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.repos.length, 1);
    assert.equal(body.repos[0].name, "demo");
    assert.equal(body.repos[0].fileCount, 1);
  });

  await t.test("streams meta.json and matching layout.bin", async () => {
    const metaRes = await fetch(`${baseUrl}/api/repo/demo/meta`);
    assert.equal(metaRes.status, 200);
    const meta = await metaRes.json();

    const binRes = await fetch(`${baseUrl}/api/repo/demo/layout`);
    assert.equal(binRes.status, 200);
    const buf = await binRes.arrayBuffer();
    assert.equal(buf.byteLength, meta.nodeCount * 32);
  });

  await t.test("reads source file lines on demand", async () => {
    const res = await fetch(`${baseUrl}/api/repo/demo/file?path=src/main.cc&limit=50`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.path, "src/main.cc");
    assert.equal(body.lines[0], "#include <iostream>");
    assert.equal(body.lines.length, 5);
  });

  await t.test("blocks path traversal outside repository root", async () => {
    const res = await fetch(`${baseUrl}/api/repo/demo/file?path=../secret.txt`);
    assert.equal(res.status, 403);
  });

  await t.test("returns 400 on malformed percent-encoded URL", async () => {
    const res = await fetch(`${baseUrl}/%E0%A4%A`);
    assert.equal(res.status, 400);
  });

  await t.test("rejects indexing missing directory", async () => {
    const res = await fetch(`${baseUrl}/api/index`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceDir: path.join(repoDir, "does-not-exist") }),
    });
    assert.equal(res.status, 400);
  });
});
