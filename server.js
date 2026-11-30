#!/usr/bin/env node
/**
 * HyperScope local HTTP server (zero external dependencies).
 * Serves the WebGL2 frontend, streams binary treemap layouts,
 * reads source files on demand, and triggers local folder indexing.
 */

const http = require("http");
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const { spawn } = require("child_process");
const { indexRepository } = require("./indexer");

const DEFAULT_PORT = Number(process.env.PORT) || 3456;
const ROOT_DIR = __dirname;
const PUBLIC_DIR = path.join(ROOT_DIR, "public");

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".bin": "application/octet-stream",
};

function createAppServer(options = {}) {
  const dataDir = options.dataDir || path.join(ROOT_DIR, "data");
  const publicDir = options.publicDir || PUBLIC_DIR;
  const repoRootCache = new Map();
  let activeIndexJob = null;

  function getRepoRoot(repoName) {
    if (repoRootCache.has(repoName)) return repoRootCache.get(repoName);
    const metaPath = path.join(dataDir, repoName, "meta.json");
    if (!fs.existsSync(metaPath)) return null;
    try {
      const fd = fs.openSync(metaPath, "r");
      const buf = Buffer.alloc(4096);
      const bytes = fs.readSync(fd, buf, 0, buf.length, 0);
      fs.closeSync(fd);
      const head = buf.toString("utf8", 0, bytes);
      const m = head.match(/"rootPath"\s*:\s*"((?:[^"\\]|\\.)*)"/);
      if (m) {
        const rootPath = JSON.parse(`"${m[1]}"`);
        repoRootCache.set(repoName, rootPath);
        return rootPath;
      }
    } catch (e) {
      console.error("Failed to read rootPath:", e.message);
    }
    return null;
  }

  function listIndexedRepos() {
    if (!fs.existsSync(dataDir)) return [];
    const entries = fs.readdirSync(dataDir, { withFileTypes: true });
    const repos = [];
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const metaPath = path.join(dataDir, e.name, "meta.json");
      const layoutPath = path.join(dataDir, e.name, "layout.bin");
      if (!fs.existsSync(metaPath) || !fs.existsSync(layoutPath)) continue;
      try {
        const fd = fs.openSync(metaPath, "r");
        const buf = Buffer.alloc(4096);
        const bytes = fs.readSync(fd, buf, 0, buf.length, 0);
        fs.closeSync(fd);
        const head = buf.toString("utf8", 0, bytes);
        const getNum = (key) => {
          const m = head.match(new RegExp(`"${key}"\\s*:\\s*(\\d+)`));
          return m ? Number(m[1]) : 0;
        };
        repos.push({
          name: e.name,
          fileCount: getNum("fileCount"),
          dirCount: getNum("dirCount"),
          totalLines: getNum("totalLines"),
          totalBytes: getNum("totalBytes"),
          rootPath: getRepoRoot(e.name) || "",
        });
      } catch {
        repos.push({ name: e.name, fileCount: 0, dirCount: 0, totalLines: 0, totalBytes: 0 });
      }
    }
    return repos;
  }

  function sendJson(res, status, obj) {
    const body = JSON.stringify(obj);
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    });
    res.end(body);
  }

  function streamFile(req, res, filePath, contentType, allowGzip = true) {
    if (!fs.existsSync(filePath)) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }
    const acceptEncoding = req.headers["accept-encoding"] || "";
    if (allowGzip && acceptEncoding.includes("gzip")) {
      res.writeHead(200, {
        "Content-Type": contentType,
        "Content-Encoding": "gzip",
        "Cache-Control": "no-cache",
      });
      fs.createReadStream(filePath).pipe(zlib.createGzip({ level: 4 })).pipe(res);
    } else {
      const stat = fs.statSync(filePath);
      res.writeHead(200, {
        "Content-Type": contentType,
        "Content-Length": stat.size,
        "Cache-Control": "no-cache",
      });
      fs.createReadStream(filePath).pipe(res);
    }
  }

  const server = http.createServer((req, res) => {
    let url;
    let pathname;
    try {
      url = new URL(req.url, `http://${req.headers.host}`);
      pathname = decodeURIComponent(url.pathname);
    } catch {
      return sendJson(res, 400, { error: "Malformed URL" });
    }

    if (pathname === "/api/repos" && req.method === "GET") {
      return sendJson(res, 200, {
        repos: listIndexedRepos(),
        indexing: activeIndexJob,
      });
    }

    if (pathname === "/api/index" && req.method === "POST") {
      if (activeIndexJob && activeIndexJob.status === "running") {
        return sendJson(res, 409, { error: "Indexing already in progress", job: activeIndexJob });
      }
      let body = "";
      let tooLarge = false;
      req.on("data", (chunk) => {
        body += chunk;
        if (body.length > 65536) {
          tooLarge = true;
          req.destroy();
        }
      });
      req.on("end", () => {
        if (tooLarge) return sendJson(res, 413, { error: "Request body too large" });
        try {
          const { sourceDir, name } = JSON.parse(body || "{}");
          if (!sourceDir || !fs.existsSync(sourceDir)) {
            return sendJson(res, 400, { error: "Directory does not exist: " + sourceDir });
          }
          const repoName = (name || path.basename(sourceDir)).replace(/[^a-zA-Z0-9._-]/g, "_");
          activeIndexJob = { repo: repoName, sourceDir, status: "running", log: "" };

          const worker = spawn(process.execPath, [
            path.join(ROOT_DIR, "indexer.js"),
            sourceDir,
            "--name",
            repoName,
            "--out",
            dataDir,
          ]);
          worker.stdout.on("data", (d) => (activeIndexJob.log += d.toString()));
          worker.stderr.on("data", (d) => (activeIndexJob.log += d.toString()));
          worker.on("close", (code) => {
            activeIndexJob.status = code === 0 ? "done" : "error";
            activeIndexJob.exitCode = code;
            repoRootCache.delete(repoName);
          });

          sendJson(res, 202, { ok: true, job: activeIndexJob });
        } catch (e) {
          sendJson(res, 400, { error: e.message });
        }
      });
      return;
    }

    const layoutMatch = pathname.match(/^\/api\/repo\/([^/]+)\/layout$/);
    if (layoutMatch) {
      const repo = path.basename(layoutMatch[1]);
      return streamFile(req, res, path.join(dataDir, repo, "layout.bin"), "application/octet-stream", true);
    }

    const metaMatch = pathname.match(/^\/api\/repo\/([^/]+)\/meta$/);
    if (metaMatch) {
      const repo = path.basename(metaMatch[1]);
      return streamFile(req, res, path.join(dataDir, repo, "meta.json"), "application/json; charset=utf-8", true);
    }

    const fileMatch = pathname.match(/^\/api\/repo\/([^/]+)\/file$/);
    if (fileMatch) {
      const repo = path.basename(fileMatch[1]);
      const relPath = url.searchParams.get("path") || "";
      const maxLines = Math.min(20000, Math.max(10, Number(url.searchParams.get("limit")) || 12000));
      const rootPath = getRepoRoot(repo);
      if (!rootPath) return sendJson(res, 404, { error: "Repo not found" });

      const absPath = path.resolve(rootPath, relPath);
      const normRoot = path.resolve(rootPath);
      if (!absPath.startsWith(normRoot + path.sep) && absPath !== normRoot) {
        return sendJson(res, 403, { error: "Forbidden path" });
      }
      if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) {
        return sendJson(res, 404, { error: "File not found" });
      }

      try {
        const stat = fs.statSync(absPath);
        const readLen = Math.min(stat.size, 1572864);
        const fd = fs.openSync(absPath, "r");
        const buf = Buffer.alloc(readLen);
        fs.readSync(fd, buf, 0, readLen, 0);
        fs.closeSync(fd);

        const text = buf.toString("utf8");
        const allLines = text.split(/\r?\n/);
        const truncated = allLines.length > maxLines || stat.size > readLen;
        const lines = allLines.slice(0, maxLines);

        return sendJson(res, 200, {
          path: relPath,
          size: stat.size,
          lines,
          truncated,
        });
      } catch (e) {
        return sendJson(res, 500, { error: e.message });
      }
    }

    let staticRel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    const staticPath = path.resolve(publicDir, staticRel);
    if (!staticPath.startsWith(publicDir)) {
      res.writeHead(403);
      return res.end("Forbidden");
    }
    const ext = path.extname(staticPath).toLowerCase();
    streamFile(req, res, staticPath, MIME_TYPES[ext] || "application/octet-stream", true);
  });

  server.listIndexedRepos = listIndexedRepos;
  return server;
}

if (require.main === module) {
  const args = process.argv.slice(2);
  let targetDir = null;
  let port = DEFAULT_PORT;

  for (let i = 0; i < args.length; i++) {
    if ((args[i] === "--port" || args[i] === "-p") && args[i + 1]) {
      port = Number(args[++i]) || DEFAULT_PORT;
    } else if (!args[i].startsWith("-") && !targetDir) {
      targetDir = args[i];
    }
  }

  if (targetDir) {
    try {
      indexRepository(targetDir, { outDir: path.join(ROOT_DIR, "data") });
    } catch (e) {
      console.error(`Failed to index '${targetDir}': ${e.message}`);
      process.exit(1);
    }
  }

  const server = createAppServer();
  server.listen(port, "127.0.0.1", () => {
    const names = server.listIndexedRepos().map((r) => r.name).join(", ") || "(none yet)";
    console.log(`\n  HyperScope running at http://127.0.0.1:${port}\n`);
    console.log(`  Indexed repos: ${names}`);
  });
}

module.exports = { createAppServer };
