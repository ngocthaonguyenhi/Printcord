// Dependency-free OpenXML (.docx) and PNG archive (.zip) builders for chat snapshots.
//
// Stacks sequential PNG chat screenshot strips row-by-row across standard Letter pages
// with 1-inch margins (6.5" printable width) — matching Google Docs & Word defaults so
// uploading or opening the .docx in Google Docs reproduces the exact stacked chat layout.
import { formatDateTime, pad2 } from "./util.js";
import { ZipWriter } from "./zip.js";

const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

// OpenXML units:
// - Twips (1/20 pt, 1440 twips = 1 inch) for page size & margins.
// - EMUs (English Metric Units, 914400 EMUs = 1 inch) for DrawingML images.
const PAGE_WIDTH_TWIPS = 12240; // 8.5 in
const PAGE_HEIGHT_TWIPS = 15840; // 11.0 in
const MARGIN_LR_TWIPS = 1440; // 1.0 in left/right (Google Docs default 6.5" column width)
const MARGIN_TB_TWIPS = 864; // 0.6 in top/bottom (9.8" printable vertical space)
const CONTENT_WIDTH_EMU = Math.round(6.5 * 914400); // 5,943,600 EMUs (6.5 in)
const MAX_IMAGE_HEIGHT_EMU = Math.round(9.5 * 914400); // 8,686,800 EMUs (9.5 in)

// Google Docs refuses to convert .docx files larger than 50 MB into native Google Docs format.
// Keep .docx comfortably below 38 MB by transcoding only the heaviest photo frames to 0.90 JPEG when needed.
const GOOGLE_DOCS_SAFE_BYTES = 38 * 1024 * 1024;
const JPEG_TRANSCODE_MIN_BYTES = 220 * 1024;

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

export function escapeXml(value) {
  return String(value == null ? "" : value)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/**
 * Read pixel dimensions `{ width, height }` from a PNG's 24-byte IHDR header.
 * Returns `null` if the bytes do not start with a valid PNG IHDR chunk.
 * @param {Uint8Array|ArrayBuffer} input
 */
export function readPngDimensions(input) {
  const bytes = input instanceof Uint8Array ? input : input instanceof ArrayBuffer ? new Uint8Array(input) : null;
  if (!bytes || bytes.byteLength < 24) return null;
  for (let i = 0; i < PNG_SIG.length; i++) {
    if (bytes[i] !== PNG_SIG[i]) return null;
  }
  // Bytes 12..16 must be ASCII "IHDR"
  if (bytes[12] !== 0x49 || bytes[13] !== 0x48 || bytes[14] !== 0x44 || bytes[15] !== 0x52) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);
  if (!width || !height) return null;
  return { width, height };
}

async function resolveFrameDimensions(frame) {
  if (Number.isFinite(frame.width) && frame.width > 0 && Number.isFinite(frame.height) && frame.height > 0) {
    return { width: Math.round(frame.width), height: Math.round(frame.height) };
  }
  const data = frame.blob || frame.bytes;
  if (data instanceof Uint8Array || data instanceof ArrayBuffer) {
    return readPngDimensions(data) || { width: 1640, height: 800 };
  }
  if (data && typeof data.slice === "function") {
    const head = new Uint8Array(await data.slice(0, 32).arrayBuffer());
    return readPngDimensions(head) || { width: 1640, height: 800 };
  }
  return { width: 1640, height: 800 };
}

/** Compute proportional DrawingML `(cx, cy)` in EMUs fitting inside a Google Docs page. */
export function computeDocxImageExtent(width, height) {
  const w = Math.max(1, Number(width) || 1640);
  const h = Math.max(1, Number(height) || 800);
  let cx = CONTENT_WIDTH_EMU;
  let cy = Math.max(1, Math.round(cx * (h / w)));
  if (cy > MAX_IMAGE_HEIGHT_EMU) {
    const ratio = MAX_IMAGE_HEIGHT_EMU / cy;
    cx = Math.max(1, Math.round(cx * ratio));
    cy = MAX_IMAGE_HEIGHT_EMU;
  }
  return { cx, cy };
}

function snapshotFilename(index, total, ext = "png") {
  const digits = Math.max(4, String(total || 1).length);
  return `snapshot_${String(index + 1).padStart(digits, "0")}.${ext}`;
}

function buildContentTypesXml() {
  return (
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
    `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
    `<Default Extension="xml" ContentType="application/xml"/>` +
    `<Default Extension="png" ContentType="image/png"/>` +
    `<Default Extension="jpg" ContentType="image/jpeg"/>` +
    `<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>` +
    `<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>` +
    `<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>` +
    `<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>` +
    `</Types>`
  );
}

function buildRootRelsXml() {
  return (
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>` +
    `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>` +
    `<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>` +
    `</Relationships>`
  );
}

function buildCorePropsXml({ title, subject, exportedAt }) {
  const iso = exportedAt && !Number.isNaN(Date.parse(exportedAt)) ? new Date(exportedAt).toISOString() : new Date().toISOString();
  return (
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
    `<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" ` +
    `xmlns:dc="http://purl.org/dc/elements/1.1/" ` +
    `xmlns:dcterms="http://purl.org/dc/terms/" ` +
    `xmlns:dcmitype="http://purl.org/dc/dcmitype/" ` +
    `xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">` +
    `<dc:title>${escapeXml(title)}</dc:title>` +
    `<dc:subject>${escapeXml(subject || "")}</dc:subject>` +
    `<dc:creator>Message Exporter for Discord</dc:creator>` +
    `<dcterms:created xsi:type="dcterms:W3CDTF">${escapeXml(iso)}</dcterms:created>` +
    `<dcterms:modified xsi:type="dcterms:W3CDTF">${escapeXml(iso)}</dcterms:modified>` +
    `</cp:coreProperties>`
  );
}

function buildAppPropsXml() {
  return (
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
    `<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties">` +
    `<Application>Message Exporter for Discord</Application>` +
    `</Properties>`
  );
}

function buildStylesXml() {
  return (
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
    `<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">` +
    `<w:docDefaults>` +
    `<w:rPrDefault><w:rPr>` +
    `<w:rFonts w:ascii="Be Vietnam Pro" w:hAnsi="Be Vietnam Pro" w:cs="Arial"/>` +
    `<w:sz w:val="22"/><w:szCs w:val="22"/>` +
    `</w:rPr></w:rPrDefault>` +
    `<w:pPrDefault><w:pPr><w:spacing w:before="0" w:after="80" w:line="240" w:lineRule="auto"/></w:pPr></w:pPrDefault>` +
    `</w:docDefaults>` +
    `<w:style w:type="paragraph" w:default="1" w:styleId="Normal">` +
    `<w:name w:val="Normal"/>` +
    `</w:style>` +
    `</w:styles>`
  );
}

function buildDocumentRelsXml(mediaEntries) {
  const rels = [
    `<Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>`,
  ];
  for (const entry of mediaEntries) {
    rels.push(
      `<Relationship Id="${entry.rId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/${escapeXml(entry.filename)}"/>`
    );
  }
  return (
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    rels.join("") +
    `</Relationships>`
  );
}

function buildDrawingParagraphXml({ docPrId, rId, filename, label, cx, cy }) {
  const safeName = escapeXml(filename);
  const safeDescr = escapeXml(label || filename);
  return (
    `<w:p>` +
    `<w:pPr><w:spacing w:before="0" w:after="80" w:line="240" w:lineRule="auto"/><w:jc w:val="center"/></w:pPr>` +
    `<w:r><w:drawing>` +
    `<wp:inline distT="0" distB="0" distL="0" distR="0">` +
    `<wp:extent cx="${cx}" cy="${cy}"/>` +
    `<wp:effectExtent l="0" t="0" r="0" b="0"/>` +
    `<wp:docPr id="${docPrId}" name="${safeName}" descr="${safeDescr}"/>` +
    `<wp:cNvGraphicFramePr>` +
    `<a:graphicFrameLocks xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" noChangeAspect="1"/>` +
    `</wp:cNvGraphicFramePr>` +
    `<a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">` +
    `<a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">` +
    `<pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">` +
    `<pic:nvPicPr>` +
    `<pic:cNvPr id="${docPrId}" name="${safeName}" descr="${safeDescr}"/>` +
    `<pic:cNvPicPr><a:picLocks noChangeAspect="1" noChangeArrowheads="1"/></pic:cNvPicPr>` +
    `</pic:nvPicPr>` +
    `<pic:blipFill>` +
    `<a:blip r:embed="${rId}"/>` +
    `<a:stretch><a:fillRect/></a:stretch>` +
    `</pic:blipFill>` +
    `<pic:spPr bwMode="auto">` +
    `<a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>` +
    `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>` +
    `</pic:spPr>` +
    `</pic:pic>` +
    `</a:graphicData>` +
    `</a:graphic>` +
    `</wp:inline>` +
    `</w:drawing></w:r>` +
    `</w:p>`
  );
}

function buildHeaderParagraphsXml({ title, subtitle }) {
  const out = [];
  if (title) {
    out.push(
      `<w:p>` +
        `<w:pPr><w:spacing w:before="0" w:after="40"/></w:pPr>` +
        `<w:r><w:rPr><w:b/><w:color w:val="1F2329"/><w:sz w:val="32"/><w:szCs w:val="32"/></w:rPr>` +
        `<w:t>${escapeXml(title)}</w:t></w:r>` +
        `</w:p>`
    );
  }
  if (subtitle) {
    out.push(
      `<w:p>` +
        `<w:pPr>` +
        `<w:pBdr><w:bottom w:val="single" w:sz="6" w:space="6" w:color="D0D5DD"/></w:pBdr>` +
        `<w:spacing w:before="0" w:after="160"/>` +
        `</w:pPr>` +
        `<w:r><w:rPr><w:color w:val="667085"/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr>` +
        `<w:t>${escapeXml(subtitle)}</w:t></w:r>` +
        `</w:p>`
    );
  }
  return out.join("");
}

function buildDocumentXml({ title, subtitle, drawingParagraphs }) {
  return (
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
    `<w:document ` +
    `xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" ` +
    `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ` +
    `xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing">` +
    `<w:body>` +
    buildHeaderParagraphsXml({ title, subtitle }) +
    drawingParagraphs.join("") +
    `<w:sectPr>` +
    `<w:pgSz w:w="${PAGE_WIDTH_TWIPS}" w:h="${PAGE_HEIGHT_TWIPS}"/>` +
    `<w:pgMar w:top="${MARGIN_TB_TWIPS}" w:right="${MARGIN_LR_TWIPS}" w:bottom="${MARGIN_TB_TWIPS}" w:left="${MARGIN_LR_TWIPS}" w:header="540" w:footer="540" w:gutter="0"/>` +
    `</w:sectPr>` +
    `</w:body>` +
    `</w:document>`
  );
}

function describeMeta(frames, ctx = {}, options = {}) {
  const channelLabel = ctx.channel ? (ctx.guild ? `#${ctx.channel.name}` : ctx.channel.name) : "Chat";
  const baseTitle = ctx.guild ? `${ctx.guild.name} / ${channelLabel}` : channelLabel;
  const title = options.title || `${baseTitle} (snapshot ver.)`;

  const totalMessages = frames.reduce((sum, f) => sum + (Number(f.messageCount) || 0), 0);
  const firstTs = frames.find((f) => f.firstTimestamp)?.firstTimestamp || null;
  const lastTs = [...frames].reverse().find((f) => f.lastTimestamp)?.lastTimestamp || null;

  const metaParts = [`${frames.length.toLocaleString("en-US")} snapshot${frames.length === 1 ? "" : "s"}`];
  if (totalMessages > 0) metaParts.push(`${totalMessages.toLocaleString("en-US")} messages`);
  if (firstTs && lastTs) {
    const start = formatDateTime(firstTs).slice(0, 16);
    const end = formatDateTime(lastTs).slice(0, 16);
    metaParts.push(start === end ? start : `${start} → ${end}`);
  }
  if (options.modeLabel) metaParts.push(options.modeLabel);
  if (ctx.partial || options.partial) metaParts.push("partial");
  const subtitle = options.includeHeader === false ? "" : metaParts.join(" · ");

  return { title: options.includeHeader === false ? "" : title, docTitle: title, subtitle };
}

function populateDocxXmlEntries(zip, { docTitle, title, subtitle, mediaEntries, drawingParagraphs, exportedAt }, mtime) {
  zip.addBytes("[Content_Types].xml", buildContentTypesXml(), mtime);
  zip.addBytes("_rels/.rels", buildRootRelsXml(), mtime);
  zip.addBytes("docProps/core.xml", buildCorePropsXml({ title: docTitle, subject: subtitle, exportedAt }), mtime);
  zip.addBytes("docProps/app.xml", buildAppPropsXml(), mtime);
  zip.addBytes("word/styles.xml", buildStylesXml(), mtime);
  zip.addBytes("word/_rels/document.xml.rels", buildDocumentRelsXml(mediaEntries), mtime);
  zip.addBytes("word/document.xml", buildDocumentXml({ title, subtitle, drawingParagraphs }), mtime);
}

/**
 * Synchronously package byte-backed PNG snapshot frames (`{ bytes: Uint8Array, ... }`)
 * into an OpenXML `.docx` `Uint8Array` (used by unit tests and CLI generators).
 */
export function buildSnapshotsDocxSync(frames, ctx = {}, options = {}) {
  if (!Array.isArray(frames) || frames.length === 0) {
    throw new Error("No snapshot frames to package into DOCX.");
  }
  const zip = new ZipWriter();
  const mtime = ctx.exportedAt && !Number.isNaN(Date.parse(ctx.exportedAt)) ? new Date(ctx.exportedAt) : new Date();
  const { title, docTitle, subtitle } = describeMeta(frames, ctx, options);
  const mediaEntries = [];
  const drawingParagraphs = [];

  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    if (!(f.bytes instanceof Uint8Array)) throw new Error(`Snapshot frame ${i + 1} requires Uint8Array bytes.`);
    const dims =
      (Number.isFinite(f.width) && f.width > 0 && Number.isFinite(f.height) && f.height > 0
        ? { width: Math.round(f.width), height: Math.round(f.height) }
        : readPngDimensions(f.bytes)) || { width: 1640, height: 800 };
    const { cx, cy } = computeDocxImageExtent(dims.width, dims.height);
    const filename = snapshotFilename(i, frames.length);
    const rId = `rIdImg${i + 1}`;
    const label = f.label || `Snapshot ${i + 1}${f.firstTimestamp ? ` (${formatDateTime(f.firstTimestamp)})` : ""}`;

    mediaEntries.push({ rId, filename });
    drawingParagraphs.push(buildDrawingParagraphXml({ docPrId: i + 1, rId, filename, label, cx, cy }));
    zip.addBytes(`word/media/${filename}`, f.bytes, mtime);
  }

  populateDocxXmlEntries(
    zip,
    { docTitle, title, subtitle, mediaEntries, drawingParagraphs, exportedAt: ctx.exportedAt },
    mtime
  );
  return zip.toUint8Array();
}

async function transcodeBlobToJpeg(pngBlob, quality = 0.9) {
  if (typeof document === "undefined" || typeof createImageBitmap !== "function") return null;
  const bmp = await createImageBitmap(pngBlob);
  try {
    const canvas = document.createElement("canvas");
    canvas.width = bmp.width;
    canvas.height = bmp.height;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#313338";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bmp, 0, 0);
    return await new Promise((resolve) => {
      canvas.toBlob((b) => resolve(b || null), "image/jpeg", quality);
    });
  } catch {
    return null;
  } finally {
    bmp.close();
  }
}

async function optimizeFramesForGoogleDocsLimit(frames) {
  const payloads = frames.map((f) => ({
    payload: f.blob || f.bytes,
    ext: "png",
    size: f.blob ? f.blob.size : f.bytes ? f.bytes.byteLength : 0,
  }));
  let totalBytes = payloads.reduce((sum, p) => sum + p.size, 0);
  if (totalBytes <= GOOGLE_DOCS_SAFE_BYTES || typeof document === "undefined") return payloads;

  // Sort candidate photo-heavy frames largest-first so text-only frames stay lossless PNG
  const heavyIndices = payloads
    .map((p, idx) => ({ idx, size: p.size }))
    .filter((x) => x.size >= JPEG_TRANSCODE_MIN_BYTES)
    .sort((a, b) => b.size - a.size);

  for (const { idx } of heavyIndices) {
    if (totalBytes <= GOOGLE_DOCS_SAFE_BYTES) break;
    const current = payloads[idx].payload;
    const blob = current instanceof Uint8Array ? new Blob([current], { type: "image/png" }) : current;
    const jpg = await transcodeBlobToJpeg(blob, 0.9);
    if (jpg && jpg.size < payloads[idx].size * 0.8) {
      totalBytes -= payloads[idx].size - jpg.size;
      payloads[idx] = { payload: jpg, ext: "jpg", size: jpg.size };
    }
  }
  return payloads;
}

/**
 * Package an array of PNG snapshot frames into a Google Docs / Word `.docx` document.
 *
 * Each frame in `frames` provides:
 *   `{ blob?: Blob, bytes?: Uint8Array, width?: number, height?: number, firstTimestamp?: string, lastTimestamp?: string, messageCount?: number, label?: string }`
 *
 * @returns {Promise<Blob>} `.docx` Blob
 */
export async function buildSnapshotsDocx(frames, ctx = {}, options = {}) {
  if (!Array.isArray(frames) || frames.length === 0) {
    throw new Error("No snapshot frames to package into DOCX.");
  }

  const zip = new ZipWriter();
  const mtime = ctx.exportedAt && !Number.isNaN(Date.parse(ctx.exportedAt)) ? new Date(ctx.exportedAt) : new Date();
  const { title, docTitle, subtitle } = describeMeta(frames, ctx, options);
  const optimized = await optimizeFramesForGoogleDocsLimit(frames);

  const mediaEntries = [];
  const drawingParagraphs = [];

  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    const { payload, ext } = optimized[i];
    if (!payload) throw new Error(`Snapshot frame ${i + 1} has no PNG payload.`);

    const dims = await resolveFrameDimensions(f);
    const { cx, cy } = computeDocxImageExtent(dims.width, dims.height);
    const filename = snapshotFilename(i, frames.length, ext);
    const rId = `rIdImg${i + 1}`;
    const label =
      f.label ||
      `Snapshot ${i + 1}${f.firstTimestamp ? ` (${formatDateTime(f.firstTimestamp)})` : ""}`;

    mediaEntries.push({ rId, filename });
    drawingParagraphs.push(
      buildDrawingParagraphXml({
        docPrId: i + 1,
        rId,
        filename,
        label,
        cx,
        cy,
      })
    );
    await zip.addFile(`word/media/${filename}`, payload, mtime);
  }

  populateDocxXmlEntries(
    zip,
    { docTitle, title, subtitle, mediaEntries, drawingParagraphs, exportedAt: ctx.exportedAt },
    mtime
  );

  if (options.asUint8Array) return zip.toUint8Array();
  const rawBlob = zip.toBlob();
  return new Blob([rawBlob], { type: DOCX_MIME });
}

/**
 * Synchronously package byte-backed PNG snapshot frames into a numbered `.zip` `Uint8Array`.
 */
export function buildSnapshotsZipSync(frames, ctx = {}) {
  if (!Array.isArray(frames) || frames.length === 0) {
    throw new Error("No snapshot frames to package into ZIP.");
  }
  const zip = new ZipWriter();
  const defaultMtime = ctx.exportedAt && !Number.isNaN(Date.parse(ctx.exportedAt)) ? new Date(ctx.exportedAt) : new Date();
  const indexLines = ["# index\tfilename\twidth\theight\tsize_bytes\tmessages\tfirst_timestamp\tlast_timestamp"];

  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    if (!(f.bytes instanceof Uint8Array)) throw new Error(`Snapshot frame ${i + 1} requires Uint8Array bytes.`);
    const dims =
      (Number.isFinite(f.width) && f.width > 0 && Number.isFinite(f.height) && f.height > 0
        ? { width: Math.round(f.width), height: Math.round(f.height) }
        : readPngDimensions(f.bytes)) || { width: 1640, height: 800 };
    const filename = snapshotFilename(i, frames.length);
    const path = `snapshots/${filename}`;
    const tsDate = f.firstTimestamp && !Number.isNaN(Date.parse(f.firstTimestamp)) ? new Date(f.firstTimestamp) : defaultMtime;

    zip.addBytes(path, f.bytes, tsDate);
    indexLines.push(
      [
        i + 1,
        path,
        dims.width,
        dims.height,
        f.bytes.byteLength,
        Number(f.messageCount) || 0,
        formatDateTime(f.firstTimestamp || ""),
        formatDateTime(f.lastTimestamp || ""),
      ].join("\t")
    );
  }
  zip.addBytes("snapshots/_index.tsv", indexLines.join("\n") + "\n", defaultMtime);
  return zip.toUint8Array();
}

/**
 * Package an array of PNG snapshot frames into a numbered `.zip` archive (`snapshots/snapshot_0001.png`, ...)
 * with `snapshots/_index.tsv`.
 */
export async function buildSnapshotsZip(frames, ctx = {}, options = {}) {
  if (!Array.isArray(frames) || frames.length === 0) {
    throw new Error("No snapshot frames to package into ZIP.");
  }

  const zip = new ZipWriter();
  const defaultMtime = ctx.exportedAt && !Number.isNaN(Date.parse(ctx.exportedAt)) ? new Date(ctx.exportedAt) : new Date();
  const indexLines = ["# index\tfilename\twidth\theight\tsize_bytes\tmessages\tfirst_timestamp\tlast_timestamp"];

  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    const payload = f.blob || f.bytes;
    if (!payload) throw new Error(`Snapshot frame ${i + 1} has no PNG payload.`);

    const dims = await resolveFrameDimensions(f);
    const filename = snapshotFilename(i, frames.length);
    const path = `snapshots/${filename}`;
    const size = payload instanceof Uint8Array ? payload.byteLength : payload.size || 0;
    const tsDate = f.firstTimestamp && !Number.isNaN(Date.parse(f.firstTimestamp)) ? new Date(f.firstTimestamp) : defaultMtime;

    await zip.addFile(path, payload, tsDate);
    indexLines.push(
      [
        i + 1,
        path,
        dims.width,
        dims.height,
        size,
        Number(f.messageCount) || 0,
        formatDateTime(f.firstTimestamp || ""),
        formatDateTime(f.lastTimestamp || ""),
      ].join("\t")
    );
  }

  zip.addBytes("snapshots/_index.tsv", indexLines.join("\n") + "\n", defaultMtime);
  if (options.asUint8Array) return zip.toUint8Array();
  return zip.toBlob();
}

export { DOCX_MIME, pad2, snapshotFilename };
