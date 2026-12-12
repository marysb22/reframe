const fs = require("fs");

// multer's fileFilter only ever sees the client-supplied Content-Type
// header for the field, which is trivially spoofable (rename any file,
// set any Content-Type) -- it is not a real security boundary on its own.
// This reads the first bytes actually written to disk and checks them
// against known file-format signatures ("magic bytes"), so a file's
// claimed type has to match what it actually is.
//
// Deliberately NOT an exhaustive validator for every nuance of every
// container format (e.g. telling a .docx apart from a plain .zip requires
// opening the archive and inspecting its internal paths, not just the
// leading bytes) -- the goal is the specific, high-value guarantee that
// something claiming to be a document/image/spreadsheet/etc. is not
// actually an executable or script, which is the exploit this closes.

const SIGNATURES = {
  pdf: [[0x25, 0x50, 0x44, 0x46]], // %PDF
  jpeg: [[0xff, 0xd8, 0xff]],
  png: [[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]],
  gif: [[0x47, 0x49, 0x46, 0x38]], // GIF8
  // WEBP/WAV are both a RIFF container -- the format tag (WEBP/WAVE) sits
  // at byte offset 8, RIFF itself at offset 0.
  riff: [[0x52, 0x49, 0x46, 0x46]],
  zip: [[0x50, 0x4b, 0x03, 0x04], [0x50, 0x4b, 0x05, 0x06], [0x50, 0x4b, 0x07, 0x08]], // also covers docx/xlsx/pptx (OOXML is a zip container)
  oleLegacyOffice: [[0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]], // legacy .doc/.xls/.ppt
  // MP4 and QuickTime (.mov) are both the ISO Base Media container -- a
  // 4-byte box-size field (which varies per file, so not itself matchable)
  // immediately followed by the 4-byte ASCII box type "ftyp" at a fixed
  // offset of 4. Virtually every real-world MP4/MOV file (camera, phone,
  // screen recorder, re-encoded) starts with an ftyp box.
  isoBaseMedia: [[0x66, 0x74, 0x79, 0x70]], // "ftyp", checked at offset 4
  // MP3 has no single reliable magic byte the way the formats above do
  // (noted below) -- an ID3v2 tag ("ID3", when present) is the one actual
  // fixed signature real MP3 files carry.
  id3: [[0x49, 0x44, 0x33]], // "ID3"
  // Chat voice notes as browsers record them: WebM (Chrome/Edge/Android,
  // an EBML container) and Ogg (Firefox); Safari/iPhone records MP4 audio
  // (the isoBaseMedia "ftyp" box above).
  ebml: [[0x1a, 0x45, 0xdf, 0xa3]],
  ogg: [[0x4f, 0x67, 0x67, 0x53]], // "OggS"
};

// Signatures that must NEVER be accepted regardless of what the upload
// claims to be -- this is what actually stops a renamed executable.
const DANGEROUS_SIGNATURES = [
  [0x4d, 0x5a], // MZ -- Windows PE (.exe/.dll)
  [0x7f, 0x45, 0x4c, 0x46], // ELF -- Linux binary
  [0x23, 0x21], // #! -- shell/interpreter script
  [0xca, 0xfe, 0xba, 0xbe], // Mach-O (macOS binary, fat)
  [0xfe, 0xed, 0xfa, 0xce], // Mach-O 32-bit
  [0xfe, 0xed, 0xfa, 0xcf], // Mach-O 64-bit
];

function matchesSignature(buf, sig, offset = 0) {
  if (buf.length < offset + sig.length) return false;
  for (let i = 0; i < sig.length; i++) {
    if (buf[offset + i] !== sig[i]) return false;
  }
  return true;
}

function matchesAny(buf, sigs, offset = 0) {
  return sigs.some((sig) => matchesSignature(buf, sig, offset));
}

/** Categories a caller can require the file to actually be. */
const CATEGORY_CHECKS = {
  pdf: (buf) => matchesAny(buf, SIGNATURES.pdf),
  image: (buf) =>
    matchesAny(buf, SIGNATURES.jpeg) ||
    matchesAny(buf, SIGNATURES.png) ||
    matchesAny(buf, SIGNATURES.gif) ||
    (matchesAny(buf, SIGNATURES.riff) && matchesSignature(buf, [0x57, 0x45, 0x42, 0x50], 8)), // RIFF....WEBP
  // Word/Excel/PowerPoint: modern (.docx/.xlsx/.pptx) is a zip container,
  // legacy (.doc/.xls/.ppt) is an OLE compound file. Accept either shape
  // rather than trying to fully parse which specific Office format it is.
  office: (buf) => matchesAny(buf, SIGNATURES.zip) || matchesAny(buf, SIGNATURES.oleLegacyOffice),
  zip: (buf) => matchesAny(buf, SIGNATURES.zip),
  // Real content-signature checks for every audio/video format this app
  // actually allows (video/mp4, video/quicktime, audio/mpeg, audio/wav --
  // see utils/uploads.js's ALLOWED_MATERIAL_TYPES), replacing a previous
  // "buf.length > 16" placeholder that accepted literally any non-empty,
  // non-dangerous-signature file -- including plain HTML, which is how an
  // HTML file spoofed as video/mp4 was accepted as a Library book file and
  // served back as executable Stored XSS (found in a full production
  // audit, fixed here). This is a real allowlist, not a blocklist: a file
  // must match one of these genuine signatures to pass, not merely avoid
  // DANGEROUS_SIGNATURES below.
  //
  // MP3 has no single universal magic byte -- a raw MPEG audio frame (no
  // ID3 tag) starts with an 11-bit frame sync (0xFF followed by a byte
  // whose top 3 bits are all set), which is checked here too since real
  // MP3 encoders commonly omit ID3 entirely. This is still a genuine
  // content check -- plain text/HTML/script content can never happen to
  // start with either pattern -- not a length-only placeholder.
  media: (buf) =>
    (matchesAny(buf, SIGNATURES.isoBaseMedia, 4)) || // MP4 / QuickTime (.mov)
    (matchesAny(buf, SIGNATURES.riff) && matchesSignature(buf, [0x57, 0x41, 0x56, 0x45], 8)) || // RIFF....WAVE
    matchesAny(buf, SIGNATURES.id3) || // MP3 with an ID3v2 tag
    (buf.length >= 2 && buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0), // raw MPEG audio frame sync (ID3-less MP3)
  // Recorded voice notes (chat): WebM, Ogg or MP4 audio.
  voice: (buf) => matchesAny(buf, SIGNATURES.ebml) || matchesAny(buf, SIGNATURES.ogg) || matchesAny(buf, SIGNATURES.isoBaseMedia, 4),
};

/**
 * Reads the first 32 bytes actually on disk and confirms they match one of
 * `allowedCategories` (from CATEGORY_CHECKS) and are never a known
 * dangerous signature. Returns { safe: true } or { safe: false, reason }.
 * Synchronous by design -- called once, right after multer finishes
 * writing a single file, before any DB row referencing it is created.
 */
function checkFileContent(filePath, allowedCategories) {
  let buf;
  try {
    const fd = fs.openSync(filePath, "r");
    buf = Buffer.alloc(32);
    fs.readSync(fd, buf, 0, 32, 0);
    fs.closeSync(fd);
  } catch (err) {
    return { safe: false, reason: "Could not read the uploaded file" };
  }

  if (DANGEROUS_SIGNATURES.some((sig) => matchesSignature(buf, sig))) {
    return { safe: false, reason: "This file's content does not match an allowed file type" };
  }

  const categories = Array.isArray(allowedCategories) ? allowedCategories : [allowedCategories];
  const matches = categories.some((cat) => CATEGORY_CHECKS[cat] && CATEGORY_CHECKS[cat](buf));
  if (!matches) {
    return { safe: false, reason: "This file's content does not match an allowed file type" };
  }
  return { safe: true };
}

/**
 * Which real image extension the file's content actually is (jpeg/png/
 * gif/webp), or null if it's none of them. Callers that accept more than
 * one valid extension (photos: .jpg/.png/.gif/.webp) use this to force
 * the stored filename's extension to match the real content instead of
 * trusting whatever the client's original filename claimed -- the same
 * reasoning as CVs always being renamed to .pdf, just with more than one
 * possible correct answer here. Only meaningful after checkFileContent(...,
 * "image") has already confirmed the content really is an image; this
 * doesn't re-check for dangerous signatures itself.
 */
function detectImageExtension(filePath) {
  let buf;
  try {
    const fd = fs.openSync(filePath, "r");
    buf = Buffer.alloc(32);
    fs.readSync(fd, buf, 0, 32, 0);
    fs.closeSync(fd);
  } catch (err) {
    return null;
  }
  if (matchesAny(buf, SIGNATURES.jpeg)) return ".jpg";
  if (matchesAny(buf, SIGNATURES.png)) return ".png";
  if (matchesAny(buf, SIGNATURES.gif)) return ".gif";
  if (matchesAny(buf, SIGNATURES.riff) && matchesSignature(buf, [0x57, 0x45, 0x42, 0x50], 8)) return ".webp";
  return null;
}

module.exports = { checkFileContent, detectImageExtension };
