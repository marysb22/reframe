// Response compression with Node's own zlib (no extra package).
//
// Why: the dashboards are large pages (masterDashborad.html alone is over
// 500 KB, plus several hundred KB of scripts) and some API answers are tens
// to hundreds of KB of JSON. Nothing compressed them, so every visit moved
// all of it over the network as plain text -- the main cause of slow loads
// on a phone or a slow connection. Compressed, these text files shrink to
// roughly a fifth of their size.
//
// Two pieces:
//   compressJson   -- API answers: a JSON body of 1 KB or more is sent
//                     gzip-encoded when the browser accepts gzip.
//   staticCompressed(root, opts)
//                  -- the site's own text files (.html, .js, .css, .json,
//                     .svg, .txt): compressed once per file version and kept
//                     in memory, so each request costs nothing extra. Same
//                     Cache-Control as before, with ETag/Last-Modified for
//                     304s. Anything else (images, PDFs, a Range request, a
//                     browser that accepts no compression) falls through to
//                     express.static unchanged.
// A proxy in front (e.g. the host's) never compresses an answer that is
// already encoded, so this can't double-compress.

const fs = require("fs");
const path = require("path");
const zlib = require("zlib");

const MIN_BYTES = 1024;
const MAX_STATIC_BYTES = 8 * 1024 * 1024;

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
};

/** The best encoding the request accepts: "br", "gzip" or null. */
function acceptedEncoding(req, allowBrotli = true) {
  const header = String(req.headers["accept-encoding"] || "");
  if (!header) return null;
  const q = {};
  for (const part of header.split(",")) {
    const [name, ...params] = part.trim().toLowerCase().split(";");
    if (!name) continue;
    let weight = 1;
    for (const p of params) {
      const m = /^\s*q\s*=\s*([0-9.]+)\s*$/.exec(p);
      if (m) weight = Number(m[1]);
    }
    q[name] = Number.isFinite(weight) ? weight : 0;
  }
  const ok = (name) => (name in q ? q[name] > 0 : "*" in q && q["*"] > 0);
  if (allowBrotli && ok("br")) return "br";
  if (ok("gzip")) return "gzip";
  return null;
}

function compressJson(req, res, next) {
  if (req.method === "HEAD" || !acceptedEncoding(req, false)) return next();
  const send = res.send;
  res.send = function sendCompressed(body) {
    const type = String(this.getHeader("Content-Type") || "");
    if (
      typeof body === "string" &&
      type.includes("json") &&
      !this.getHeader("Content-Encoding") &&
      this.statusCode !== 204 &&
      this.statusCode !== 304 &&
      Buffer.byteLength(body) >= MIN_BYTES
    ) {
      this.setHeader("Content-Encoding", "gzip");
      this.vary("Accept-Encoding");
      return send.call(this, zlib.gzipSync(body, { level: 6 }));
    }
    return send.call(this, body);
  };
  next();
}

function staticCompressed(root, { cacheControl }) {
  const base = path.resolve(root);
  const cache = new Map(); // abs path -> { key, encodings: { br, gzip } }

  function compressed(abs, stat, enc) {
    const key = `${stat.size}-${stat.mtimeMs}`;
    let entry = cache.get(abs);
    if (!entry || entry.key !== key) {
      entry = { key, encodings: {} };
      cache.set(abs, entry);
    }
    if (!entry.encodings[enc]) {
      entry.encodings[enc] = fs.promises.readFile(abs).then(
        (raw) =>
          new Promise((resolve, reject) => {
            const done = (err, out) => (err ? reject(err) : resolve(out));
            if (enc === "br") {
              zlib.brotliCompress(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 9, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.length } }, done);
            } else {
              zlib.gzip(raw, { level: 9 }, done);
            }
          })
      );
      // A failed read/compress is not kept: the next request tries again.
      entry.encodings[enc].catch(() => {
        if (cache.get(abs) === entry) delete entry.encodings[enc];
      });
    }
    return entry.encodings[enc];
  }

  return function serveCompressed(req, res, next) {
    if (req.method !== "GET" && req.method !== "HEAD") return next();
    if (req.headers.range) return next();
    let rel;
    try {
      rel = decodeURIComponent(req.path);
    } catch {
      return next();
    }
    if (rel.includes("\0")) return next();
    if (rel.endsWith("/")) rel += "index.html";
    // Dot files stay with express.static (which ignores them).
    if (rel.split("/").some((seg) => seg.startsWith("."))) return next();
    const type = TYPES[path.extname(rel).toLowerCase()];
    if (!type) return next();
    const abs = path.resolve(base, "." + rel);
    if (!abs.startsWith(base + path.sep)) return next();
    const enc = acceptedEncoding(req);
    if (!enc) return next();

    fs.stat(abs, (err, stat) => {
      if (err || !stat.isFile() || stat.size < MIN_BYTES || stat.size > MAX_STATIC_BYTES) return next();
      compressed(abs, stat, enc).then(
        (body) => {
          if (res.headersSent) return;
          res.setHeader("Content-Type", type);
          res.setHeader("Cache-Control", cacheControl(abs));
          res.setHeader("Last-Modified", stat.mtime.toUTCString());
          res.setHeader("ETag", `W/"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}-${enc}"`);
          res.vary("Accept-Encoding");
          if (req.fresh) {
            res.statusCode = 304;
            return res.end();
          }
          res.setHeader("Content-Encoding", enc);
          res.setHeader("Content-Length", body.length);
          res.statusCode = 200;
          if (req.method === "HEAD") return res.end();
          res.end(body);
        },
        () => next()
      );
    });
  };
}

module.exports = { compressJson, staticCompressed, acceptedEncoding };
