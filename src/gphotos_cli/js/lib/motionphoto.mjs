/**
 * lib/motionphoto.mjs — Pure-Node.js Motion Photo muxer, unpacker, and layout validator.
 *
 * Implements the empirically verified Google Photos Motion Photo layouts:
 * - HEIC (#1 golden): `[ftyp]...[mdat][mpvd (8B header + raw .mov/.mp4 + Samsung sefd/SEFH/SEFT)]`
 *   with `Item:Padding="8"` in `Container:Directory` XMP.
 * - JPEG (#4 golden): `[JPEG up to EOI][MotionPhoto_Data + video + MotionPhoto_Version("mpv3") + SEFH/SEFT]`
 *   with `Item:Padding="24"` in `Container:Directory` XMP.
 *
 * CRITICAL INVARIANT: All ExifTool writes (EXIF dates/tz/GPS and MotionPhoto XMP) MUST happen on the
 * standalone primary image BEFORE appending `mpvd` or the JPEG trailer. Running ExifTool after muxing
 * moves `mdat` after `mpvd` in HEIC and breaks Google Photos decoding.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { detectMediaFormat, findExiftool } from "./exif.mjs";

const SAMSUNG_SEFH_VERSION = 107;
const TAG_MOTION_PHOTO_DATA = Buffer.from([0x00, 0x00, 0x30, 0x0a]);
const TAG_MOTION_PHOTO_VERSION = Buffer.from([0x00, 0x00, 0x31, 0x0a]);
const MARKER_MOTION_PHOTO_DATA = Buffer.from("MotionPhoto_Data", "ascii");
const MARKER_MOTION_PHOTO_VERSION = Buffer.from("MotionPhoto_Version", "ascii");
const MARKER_MPV3 = Buffer.from("mpv3", "ascii");
const MARKER_SEFH = Buffer.from("SEFH", "ascii");
const MARKER_SEFT = Buffer.from("SEFT", "ascii");

const XMP_TEMPLATE_NAMESPACES = [
  'xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"',
  'xmlns:GCamera="http://ns.google.com/photos/1.0/camera/"',
  'xmlns:Container="http://ns.google.com/photos/1.0/container/"',
  'xmlns:Item="http://ns.google.com/photos/1.0/container/item/"',
];

/**
 * Parse top-level ISOBMFF boxes from a Buffer.
 */
export function inspectIsobmffBoxes(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 8) {
    return { ok: false, boxes: [], trailingBytes: buf?.length ?? 0, error: "buffer too short" };
  }
  const boxes = [];
  let off = 0;
  while (off + 8 <= buf.length) {
    const size32 = buf.readUInt32BE(off);
    const type = buf.toString("ascii", off + 4, off + 8);
    let size = size32;
    let headerSize = 8;
    if (size32 === 1) {
      if (off + 16 > buf.length) {
        return { ok: false, boxes, trailingBytes: buf.length - off, error: `truncated 64-bit box ${type}` };
      }
      const bigSize = Number(buf.readBigUInt64BE(off + 8));
      size = bigSize;
      headerSize = 16;
    } else if (size32 === 0) {
      size = buf.length - off;
    }
    if (!Number.isFinite(size) || size < headerSize || off + size > buf.length) {
      return {
        ok: false,
        boxes,
        trailingBytes: buf.length - off,
        error: `invalid box size ${size} for ${type} at offset ${off}`,
      };
    }
    boxes.push({ type, offset: off, size, headerSize });
    off += size;
  }
  return {
    ok: off === buf.length && boxes.length > 0,
    boxes,
    trailingBytes: buf.length - off,
    error: off === buf.length ? null : `${buf.length - off} trailing byte(s)`,
  };
}

/**
 * Scan JPEG markers from SOI (FF D8) through SOS (FF DA) to EOI (FF D9).
 * Returns the byte offset immediately after EOI, or null if invalid.
 */
export function findJpegEoiOffset(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) {
    return null;
  }
  let off = 2;
  while (off + 1 < buf.length) {
    if (buf[off] !== 0xff) return null;
    while (off < buf.length && buf[off] === 0xff) off++;
    if (off >= buf.length) return null;
    const marker = buf[off];
    off++;
    // Standalone markers without length
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (marker === 0xd9) return off; // EOI
    if (marker === 0xd8) continue;
    if (off + 2 > buf.length) return null;
    const segLen = buf.readUInt16BE(off);
    if (segLen < 2 || off + segLen > buf.length) return null;
    off += segLen;
    if (marker === 0xda) {
      // Entropy-coded scan data until unescaped FF D9 (or next marker != FF 00 / RSTn)
      while (off + 1 < buf.length) {
        if (buf[off] === 0xff) {
          const next = buf[off + 1];
          if (next === 0x00 || (next >= 0xd0 && next <= 0xd7) || next === 0xff) {
            off += next === 0xff ? 1 : 2;
            continue;
          }
          if (next === 0xd9) return off + 2;
          // Restart or another scan/marker inside progressive JPEG
          break;
        }
        off++;
      }
    }
  }
  return null;
}

/**
 * Validate a muxed Motion Photo container before upload.
 * Throws or returns `{ ok: false, error }` if invalid.
 */
export function validateMotionPhotoLayout(filePath, expectedFormat = null) {
  const buf = fs.readFileSync(filePath);
  const detected = detectMediaFormat(buf);
  const format = expectedFormat || detected.format;

  if (format === "heic") {
    const parsed = inspectIsobmffBoxes(buf);
    if (!parsed.ok) {
      return { ok: false, format, error: `invalid HEIC ISOBMFF layout: ${parsed.error}` };
    }
    const types = parsed.boxes.map(b => b.type);
    if (types[0] !== "ftyp") {
      return { ok: false, format, error: `HEIC must start with ftyp (got ${types[0]})` };
    }
    if (!types.includes("meta") || !types.includes("mdat")) {
      return { ok: false, format, error: `HEIC missing meta/mdat boxes: [${types.join(", ")}]` };
    }
    const last = parsed.boxes[parsed.boxes.length - 1];
    const prev = parsed.boxes[parsed.boxes.length - 2];
    if (last?.type !== "mpvd" || prev?.type !== "mdat") {
      return {
        ok: false,
        format,
        boxes: types,
        error: `HEIC MotionPhoto boxes must end with [mdat, mpvd] (got [${types.join(", ")}])`,
      };
    }
    const tail = buf.subarray(Math.max(0, buf.length - 4)).toString("ascii");
    if (tail !== "SEFT") {
      return {
        ok: false,
        format,
        boxes: types,
        error: `HEIC mpvd box must end with Samsung SEFT trailer (got ${JSON.stringify(tail)})`,
      };
    }
    return { ok: true, format, boxes: types };
  }

  if (format === "jpeg") {
    if (buf.length < 16 || buf[0] !== 0xff || buf[1] !== 0xd8 || buf[2] !== 0xff) {
      return { ok: false, format, error: "invalid JPEG SOI header" };
    }
    const eoi = findJpegEoiOffset(buf);
    if (!eoi || eoi >= buf.length) {
      return { ok: false, format, error: "JPEG MotionPhoto missing appended video payload after EOI" };
    }
    const tail = buf.subarray(Math.max(0, buf.length - 4)).toString("ascii");
    if (tail !== "SEFT") {
      return {
        ok: false,
        format,
        error: `JPEG MotionPhoto must end with Samsung SEFT trailer (got ${JSON.stringify(tail)})`,
      };
    }
    return { ok: true, format, eoiOffset: eoi };
  }

  return { ok: false, format, error: `unsupported MotionPhoto format: ${format}` };
}

function buildSefRecord(tagId, nameBuf, payloadBuf, prevTagsLen) {
  // Tag entry header: 4B tagId + 4B nameLen + nameBuf
  const tagHeader = Buffer.alloc(8 + nameBuf.length);
  tagId.copy(tagHeader, 0);
  tagHeader.writeUInt32LE(nameBuf.length, 4);
  nameBuf.copy(tagHeader, 8);

  const dataBlockLen = tagHeader.length + payloadBuf.length;
  // Directory entry (12B): 4B tagId + 4B offsetFromSefh + 4B totalBlockLen
  const dirEntry = Buffer.alloc(12);
  tagId.copy(dirEntry, 0);
  dirEntry.writeUInt32LE(prevTagsLen + dataBlockLen, 4);
  dirEntry.writeUInt32LE(dataBlockLen, 8);

  return {
    dataChunk: Buffer.concat([tagHeader, payloadBuf]),
    dirEntry,
  };
}

/**
 * Build the Samsung SEFH/SEFT trailer + MotionPhoto wrapper bytes matching
 * the verified MotionPhoto2 #1 (HEIC mpvd) and #4 (JPEG MotionPhoto_Data) formats.
 */
export function buildSamsungTagsBuffer(videoBytes, imageType, imageSize) {
  if (!Buffer.isBuffer(videoBytes) || videoBytes.length === 0) {
    throw new Error("buildSamsungTagsBuffer requires non-empty videoBytes");
  }
  const type = String(imageType || "").toLowerCase();
  if (type !== "heic" && type !== "jpeg" && type !== "jpg") {
    throw new Error(`unsupported MotionPhoto imageType: ${imageType}`);
  }

  const isHeic = type === "heic";
  const records = [];
  let accumulatedDataLen = 0;

  if (!isHeic) {
    // JPEG: MotionPhoto_Data wraps the raw video bytes directly
    const recData = buildSefRecord(
      TAG_MOTION_PHOTO_DATA,
      MARKER_MOTION_PHOTO_DATA,
      videoBytes,
      accumulatedDataLen
    );
    records.push(recData);
    accumulatedDataLen += recData.dataChunk.length;
  } else {
    // HEIC: MotionPhoto_Data is an empty pointer entry inside sefd; video precedes sefd in mpvd
    const recData = buildSefRecord(
      TAG_MOTION_PHOTO_DATA,
      MARKER_MOTION_PHOTO_DATA,
      Buffer.alloc(0),
      accumulatedDataLen
    );
    records.push(recData);
    accumulatedDataLen += recData.dataChunk.length;
  }

  const recVer = buildSefRecord(
    TAG_MOTION_PHOTO_VERSION,
    MARKER_MOTION_PHOTO_VERSION,
    MARKER_MPV3,
    accumulatedDataLen
  );
  records.push(recVer);
  accumulatedDataLen += recVer.dataChunk.length;

  const sefhHeader = Buffer.alloc(12);
  MARKER_SEFH.copy(sefhHeader, 0);
  sefhHeader.writeUInt32LE(SAMSUNG_SEFH_VERSION, 4);
  sefhHeader.writeUInt32LE(records.length, 8);

  const dirBuf = Buffer.concat(records.map(r => r.dirEntry));
  const dataBuf = Buffer.concat(records.map(r => r.dataChunk));
  const seftHeaderLen = sefhHeader.length + dirBuf.length;

  const seftTail = Buffer.alloc(8);
  seftTail.writeUInt32LE(seftHeaderLen, 0);
  MARKER_SEFT.copy(seftTail, 4);

  const sefPayload = Buffer.concat([dataBuf, sefhHeader, dirBuf, seftTail]);

  if (!isHeic) {
    // JPEG footer: [MotionPhoto_Data + video][MotionPhoto_Version][SEFH...SEFT]
    return {
      trailer: sefPayload,
      padding: 24,
      motionLength: sefPayload.length - 24,
    };
  }

  // HEIC: sefd box wraps sefPayload, and mpvd box wraps [videoBytes + sefdBox]
  // Note: for HEIC, MotionPhoto_Data directory entry offset points back to start of video inside mpvd
  // Patch the first directory entry inside dirBuf so offset = videoBytes.length + 8 (sefd header)
  const sefdHeader = Buffer.alloc(8);
  sefdHeader.writeUInt32BE(8 + sefPayload.length, 0);
  sefdHeader.write("sefd", 4, "ascii");
  const sefdBox = Buffer.concat([sefdHeader, sefPayload]);

  // Keep SamsungTags SEFH directory offset coherent with MotionPhoto2:
  // MotionPhoto_Data has offset = videoBytes.length + 8 + dataChunkLen (distance from mpvd payload start to sefh)
  // Recompute directory entry 0 offset for HEIC:
  // In SamsungTags.py for HEIC, imageSize isn't needed inside sefd except SEFH offsets are relative to SEFH.
  // Actually SamsungTags.py calculates offset = total data before SEFH + current dataBlockLen, then subtracts 0
  // because records[0] already wrote prevTagsLen + dataBlockLen! No patching needed, and the file #1 in our
  // live test used that exact relative SEFH encoding.
  const mpvdPayloadLen = videoBytes.length + sefdBox.length;
  const mpvdHeader = Buffer.alloc(8);
  mpvdHeader.writeUInt32BE(8 + mpvdPayloadLen, 0);
  mpvdHeader.write("mpvd", 4, "ascii");
  const mpvdBox = Buffer.concat([mpvdHeader, videoBytes, sefdBox]);

  void imageSize;
  return {
    trailer: mpvdBox,
    padding: 8,
    motionLength: mpvdPayloadLen,
  };
}

/**
 * Read QuickTime StillImageTime presentation timestamp (microseconds) from a companion video.
 * Returns -1 if no StillImageTime track is present.
 */
export function readStillImageTimestampUs(videoPath) {
  const bin = findExiftool();
  let xml = "";
  try {
    xml = execFileSync(
      bin,
      ["-X", "-ee", "-n", "-QuickTime:StillImageTime", "-QuickTime:TrackDuration", videoPath],
      { encoding: "utf8", timeout: 15000 }
    );
  } catch (e) {
    if (e?.stdout) xml = String(e.stdout);
    else return -1;
  }
  const sitMatch = xml.match(/<Track(\d+):StillImageTime>-1<\/Track\1:StillImageTime>/);
  if (!sitMatch) return -1;
  const trackNum = sitMatch[1];
  const durRe = new RegExp(`<Track${trackNum}:TrackDuration>([0-9]+(?:\\.[0-9]+)?)</Track${trackNum}:TrackDuration>`);
  const durMatch = xml.match(durRe);
  if (!durMatch) return -1;
  const sec = Number(durMatch[1]);
  if (!Number.isFinite(sec) || sec < 0) return -1;
  return Math.round(sec * 1e6);
}

/**
 * Read existing XMP XML from an image via ExifTool (returns "" if none).
 */
function readRawXmpXml(imagePath) {
  const bin = findExiftool();
  try {
    const out = execFileSync(bin, ["-XMP", "-b", imagePath], {
      encoding: "utf8",
      timeout: 15000,
      maxBuffer: 16 * 1024 * 1024,
    });
    return out || "";
  } catch {
    return "";
  }
}

/**
 * Build a complete Motion Photo XMP packet, preserving non-MotionPhoto metadata
 * from `existingXmpXml` (such as HDRGainMap, exif:DateTimeOriginal, apdi, etc.).
 */
export function buildMotionPhotoXmp(
  existingXmpXml,
  {
    primaryMime = "image/heic",
    videoMime = "video/quicktime",
    padding = 8,
    motionLength,
    timestampUs = -1,
  }
) {
  const xml = String(existingXmpXml || "");
  const nsSet = new Map();
  for (const ns of XMP_TEMPLATE_NAMESPACES) {
    const eq = ns.indexOf("=");
    nsSet.set(ns.slice(0, eq), ns.slice(eq + 2, -1));
  }

  // Extract existing namespaces, attributes, and inner elements from <rdf:Description ...>
  const preservedAttrs = new Map();
  let preservedChildren = "";
  const descMatch = xml.match(/<rdf:Description\b([\s\S]*?)(?:\/>|>([\s\S]*?)<\/rdf:Description>)/);
  if (descMatch) {
    const attrText = descMatch[1] || "";
    const attrRe = /([A-Za-z_][\w:.-]*)\s*=\s*"([^"]*)"/g;
    let m;
    while ((m = attrRe.exec(attrText)) !== null) {
      const [, name, val] = m;
      if (name.startsWith("xmlns:")) {
        nsSet.set(name, val);
      } else if (
        name === "rdf:about" ||
        name.startsWith("GCamera:MotionPhoto") ||
        name.startsWith("GCamera:MicroVideo")
      ) {
        continue;
      } else {
        preservedAttrs.set(name, val);
      }
    }
    if (descMatch[2]) {
      preservedChildren = descMatch[2]
        .replace(/<Container:Directory>[\s\S]*?<\/Container:Directory>/g, "")
        .replace(/<GCamera:MotionPhoto[^>]*>[\s\S]*?<\/GCamera:MotionPhoto[^>]*>/g, "")
        .trim();
    }
  }

  preservedAttrs.set("GCamera:MotionPhoto", "1");
  preservedAttrs.set("GCamera:MotionPhotoVersion", "1");
  preservedAttrs.set("GCamera:MotionPhotoPresentationTimestampUs", String(timestampUs));

  const nsLines = [...nsSet.entries()].map(([k, v]) => `${k}="${v}"`);
  const attrLines = [...preservedAttrs.entries()].map(([k, v]) => `${k}="${v}"`);

  return [
    `<?xpacket begin='\ufeff' id='W5M0MpCehiHzreSzNTczkc9d'?>`,
    `<x:xmpmeta xmlns:x="adobe:ns:meta/">`,
    `  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">`,
    `    <rdf:Description rdf:about=""`,
    ...nsLines.filter(l => !l.startsWith("xmlns:rdf=")).map(l => `      ${l}`),
    ...attrLines.map(l => `      ${l}`),
    `    >`,
    ...(preservedChildren ? [`      ${preservedChildren}`] : []),
    `      <Container:Directory>`,
    `        <rdf:Seq>`,
    `          <rdf:li rdf:parseType="Resource">`,
    `            <Container:Item`,
    `              Item:Mime="${primaryMime}"`,
    `              Item:Semantic="Primary"`,
    `              Item:Length="0"`,
    `              Item:Padding="${padding}"`,
    `            />`,
    `          </rdf:li>`,
    `          <rdf:li rdf:parseType="Resource">`,
    `            <Container:Item`,
    `              Item:Mime="${videoMime}"`,
    `              Item:Semantic="MotionPhoto"`,
    `              Item:Length="${motionLength}"`,
    `            />`,
    `          </rdf:li>`,
    `        </rdf:Seq>`,
    `      </Container:Directory>`,
    `    </rdf:Description>`,
    `  </rdf:RDF>`,
    `</x:xmpmeta>`,
    `<?xpacket end='w'?>`,
  ].join("\n");
}

/**
 * Inspect whether a single local image already contains an embedded Motion Photo video.
 */
export function detectEmbeddedMotionPhoto(filePath) {
  const buf = fs.readFileSync(filePath);
  const detected = detectMediaFormat(buf);
  if (detected.format === "heic") {
    const parsed = inspectIsobmffBoxes(buf);
    const mpvd = parsed.boxes.find(b => b.type === "mpvd") || null;
    if (mpvd) {
      return {
        isMotionPhoto: true,
        format: "heic",
        mpvdBox: mpvd,
        isTrailing: parsed.boxes[parsed.boxes.length - 1]?.type === "mpvd",
      };
    }
    return { isMotionPhoto: false, format: "heic" };
  }
  if (detected.format === "jpeg") {
    const eoi = findJpegEoiOffset(buf);
    if (eoi && eoi < buf.length && buf.subarray(eoi).includes(MARKER_SEFT)) {
      return { isMotionPhoto: true, format: "jpeg", eoiOffset: eoi };
    }
    return { isMotionPhoto: false, format: "jpeg" };
  }
  return { isMotionPhoto: false, format: detected.format };
}

/**
 * Unpack an already-muxed Motion Photo (HEIC or JPEG) into standalone primary image + video.
 */
export function unpackMotionPhoto(filePath, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  const buf = fs.readFileSync(filePath);
  const detected = detectMediaFormat(buf);
  const stem = path.parse(filePath).name;

  if (detected.format === "heic") {
    const parsed = inspectIsobmffBoxes(buf);
    const mpvdIdx = parsed.boxes.findIndex(b => b.type === "mpvd");
    if (mpvdIdx < 0) return null;
    if (mpvdIdx !== parsed.boxes.length - 1) {
      throw new Error(
        `cannot safely unpack HEIC with misplaced mpvd box at index ${mpvdIdx}: [${parsed.boxes.map(b => b.type).join(", ")}]`
      );
    }
    const mpvd = parsed.boxes[mpvdIdx];
    const primaryPath = path.join(destDir, `${stem}_primary.heic`);
    fs.writeFileSync(primaryPath, buf.subarray(0, mpvd.offset));

    const payload = buf.subarray(mpvd.offset + mpvd.headerSize, mpvd.offset + mpvd.size);
    const inner = inspectIsobmffBoxes(payload);
    let videoEnd = payload.length;
    const sefdBox = inner.boxes.find(b => b.type === "sefd");
    if (sefdBox) videoEnd = sefdBox.offset;
    const videoBytes = payload.subarray(0, videoEnd);
    const vidDet = detectMediaFormat(videoBytes);
    const videoExt = vidDet.ext || ".mov";
    const videoPath = path.join(destDir, `${stem}_motion${videoExt}`);
    fs.writeFileSync(videoPath, videoBytes);
    return { primaryPath, videoPath, format: "heic", videoFormat: vidDet.format };
  }

  if (detected.format === "jpeg") {
    const eoi = findJpegEoiOffset(buf);
    if (!eoi || eoi >= buf.length) return null;
    const primaryPath = path.join(destDir, `${stem}_primary.jpg`);
    fs.writeFileSync(primaryPath, buf.subarray(0, eoi));

    // Extract embedded video via exiftool MotionPhotoVideo tag, falling back to ftyp search
    const videoPathBase = path.join(destDir, `${stem}_motion`);
    const bin = findExiftool();
    let videoBytes = null;
    try {
      const raw = execFileSync(bin, ["-b", "-MotionPhotoVideo", filePath], {
        maxBuffer: 128 * 1024 * 1024,
        timeout: 20000,
      });
      if (raw && raw.length > 16) videoBytes = raw;
    } catch {
      videoBytes = null;
    }
    if (!videoBytes) {
      const ftypIdx = buf.indexOf(Buffer.from("ftyp", "ascii"), eoi);
      if (ftypIdx >= eoi + 4) {
        const inner = inspectIsobmffBoxes(buf.subarray(ftypIdx - 4));
        let len = 0;
        for (const b of inner.boxes) {
          if (b.type === "sefd") break;
          len = b.offset + b.size;
        }
        if (len > 0) videoBytes = buf.subarray(ftypIdx - 4, ftypIdx - 4 + len);
      }
    }
    if (!videoBytes || videoBytes.length < 16) {
      throw new Error("failed to extract embedded video from JPEG Motion Photo");
    }
    const vidDet = detectMediaFormat(videoBytes);
    const videoPath = `${videoPathBase}${vidDet.ext || ".mp4"}`;
    fs.writeFileSync(videoPath, videoBytes);
    return { primaryPath, videoPath, format: "jpeg", videoFormat: vidDet.format };
  }

  return null;
}

/**
 * Mux a standalone primary image (with EXIF already rewritten!) and companion video
 * into a verified Google Photos Motion Photo at `outputPath`.
 */
export function muxMotionPhoto({ primaryPath, videoPath, outputPath, log = () => {} }) {
  const primaryHead = fs.readFileSync(primaryPath);
  const imgDet = detectMediaFormat(primaryHead);
  if (imgDet.format !== "heic" && imgDet.format !== "jpeg") {
    throw new Error(`MotionPhoto muxing requires HEIC or JPEG primary image (got ${imgDet.format})`);
  }

  const videoBytes = fs.readFileSync(videoPath);
  const vidDet = detectMediaFormat(videoBytes);
  const videoMime = vidDet.format === "mov" ? "video/quicktime" : "video/mp4";

  const stagingDir = fs.mkdtempSync(path.join(path.dirname(outputPath), ".mp_stage_"));
  try {
    const stagedPrimary = path.join(stagingDir, `primary${imgDet.ext}`);
    fs.copyFileSync(primaryPath, stagedPrimary);

    const { trailer, padding, motionLength } = buildSamsungTagsBuffer(
      videoBytes,
      imgDet.format,
      primaryHead.length
    );
    const timestampUs = readStillImageTimestampUs(videoPath);
    const existingXmp = readRawXmpXml(stagedPrimary);
    const xmpPacket = buildMotionPhotoXmp(existingXmp, {
      primaryMime: imgDet.mime,
      videoMime,
      padding,
      motionLength,
      timestampUs,
    });

    const xmpPath = path.join(stagingDir, "motion.xmp");
    fs.writeFileSync(xmpPath, xmpPacket, "utf8");

    const bin = findExiftool();
    execFileSync(bin, ["-overwrite_original", "-P", `-tagsfromfile`, xmpPath, "-xmp", stagedPrimary], {
      encoding: "utf8",
      timeout: 20000,
    });

    const finalPrimaryBytes = fs.readFileSync(stagedPrimary);
    // Recompute trailer for exact final primary size (no-op for HEIC/JPEG lengths, keeps API clean)
    const finalTags = buildSamsungTagsBuffer(videoBytes, imgDet.format, finalPrimaryBytes.length);
    fs.writeFileSync(outputPath, Buffer.concat([finalPrimaryBytes, finalTags.trailer]));

    const check = validateMotionPhotoLayout(outputPath, imgDet.format);
    if (!check.ok) {
      throw new Error(`MotionPhoto post-mux layout validation failed: ${check.error}`);
    }
    log(
      `已封装 MotionPhoto (${imgDet.format} + ${vidDet.format}, tsUs=${timestampUs}, layout=${
        check.boxes ? check.boxes.join("→") : "JPEG+SEFT"
      })`
    );
    return {
      ok: true,
      format: imgDet.format,
      videoFormat: vidDet.format,
      timestampUs,
      padding: finalTags.padding,
      motionLength: finalTags.motionLength,
      validation: check,
    };
  } finally {
    fs.rmSync(stagingDir, { recursive: true, force: true });
  }
}
