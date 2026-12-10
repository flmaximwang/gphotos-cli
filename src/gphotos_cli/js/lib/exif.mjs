/**
 * lib/exif.mjs — Local EXIF/XMP inspection and rewriting via ExifTool + magic-byte format detection.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { formatExifOffset, parseFixedTzOffsetMs } from "./tz.mjs";

const pad2 = n => String(n).padStart(2, "0");

const EXIFTOOL_CANDIDATES = [
  process.env.EXIFTOOL_BIN,
  "/opt/homebrew/bin/exiftool",
  "/usr/local/bin/exiftool",
  "/usr/bin/exiftool",
  "exiftool",
].filter(Boolean);

let _resolvedExiftool = null;

export function findExiftool() {
  if (_resolvedExiftool) return _resolvedExiftool;
  for (const bin of EXIFTOOL_CANDIDATES) {
    try {
      if (bin.includes("/") && !fs.existsSync(bin)) continue;
      execFileSync(bin, ["-ver"], { stdio: ["ignore", "pipe", "pipe"], timeout: 5000 });
      _resolvedExiftool = bin;
      return bin;
    } catch {
      // try next
    }
  }
  throw new Error("exiftool not found (install via `brew install exiftool` or set EXIFTOOL_BIN)");
}

/**
 * Inspect file header magic bytes to determine real container format.
 * Important because Google Photos may name a HEIC file with a `.jpg` extension,
 * and exiftool refuses to write if the filename extension mismatches the container.
 */
export function detectMediaFormat(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) {
    return { ext: null, mime: "application/octet-stream", format: "unknown" };
  }
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { ext: ".jpg", mime: "image/jpeg", format: "jpeg" };
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { ext: ".png", mime: "image/png", format: "png" };
  }
  // GIF: GIF87a / GIF89a
  if (buf.subarray(0, 3).toString("ascii") === "GIF") {
    return { ext: ".gif", mime: "image/gif", format: "gif" };
  }
  // WEBP: RIFF....WEBP
  if (
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return { ext: ".webp", mime: "image/webp", format: "webp" };
  }
  // ISO BMFF (HEIC / HEIF / AVIF / MP4 / MOV): ....ftyp<brand>
  if (buf.subarray(4, 8).toString("ascii") === "ftyp") {
    const brand = buf.subarray(8, 12).toString("ascii").toLowerCase();
    if (["heic", "heix", "hevc", "hevx", "mif1", "msf1"].includes(brand)) {
      return { ext: ".heic", mime: "image/heic", format: "heic" };
    }
    if (["avif", "avis"].includes(brand)) {
      return { ext: ".avif", mime: "image/avif", format: "avif" };
    }
    if (brand === "qt  ") {
      return { ext: ".mov", mime: "video/quicktime", format: "mov" };
    }
    return { ext: ".mp4", mime: "video/mp4", format: "mp4" };
  }
  // TIFF (II*\0 or MM\0*)
  if (
    (buf[0] === 0x49 && buf[1] === 0x49 && buf[2] === 0x2a && buf[3] === 0x00) ||
    (buf[0] === 0x4d && buf[1] === 0x4d && buf[2] === 0x00 && buf[3] === 0x2a)
  ) {
    return { ext: ".tif", mime: "image/tiff", format: "tiff" };
  }
  return { ext: null, mime: "application/octet-stream", format: "unknown" };
}

/**
 * Choose a safe filename whose extension matches the real container bytes.
 */
export function normalizeFilenameForBuffer(originalName, buf, fallbackStem = "photo") {
  const safeBase = path.basename(String(originalName || "").trim() || fallbackStem).replace(
    /[/\\:\0]/g,
    "_"
  );
  const detected = detectMediaFormat(buf);
  const parsed = path.parse(safeBase);
  const curExt = (parsed.ext || "").toLowerCase();

  if (!detected.ext) {
    return { filename: safeBase || `${fallbackStem}.bin`, detected, renamedExt: false };
  }

  const jpegAliases = new Set([".jpg", ".jpeg", ".jpe"]);
  const heicAliases = new Set([".heic", ".heif"]);
  const tiffAliases = new Set([".tif", ".tiff"]);

  const matches =
    curExt === detected.ext ||
    (detected.ext === ".jpg" && jpegAliases.has(curExt)) ||
    (detected.ext === ".heic" && heicAliases.has(curExt)) ||
    (detected.ext === ".tif" && tiffAliases.has(curExt));

  if (matches) {
    return { filename: safeBase, detected, renamedExt: false };
  }

  const stem = parsed.name || fallbackStem;
  return {
    filename: `${stem}${detected.ext}`,
    detected,
    renamedExt: true,
  };
}

function parseExifDateString(raw) {
  if (!raw || typeof raw !== "string") return null;
  const m = raw.trim().match(
    /^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:(Z|[+-]\d{2}:\d{2}))?/
  );
  if (!m) return null;
  return {
    year: Number(m[1]),
    month: Number(m[2]),
    day: Number(m[3]),
    hour24: Number(m[4]),
    minute: Number(m[5]),
    second: Number(m[6]),
    inlineOffset: m[7] || null,
  };
}

export function readExif(filePath) {
  const bin = findExiftool();
  const out = execFileSync(
    bin,
    [
      "-j",
      "-n",
      "-DateTimeOriginal",
      "-CreateDate",
      "-ModifyDate",
      "-OffsetTimeOriginal",
      "-OffsetTimeDigitized",
      "-OffsetTime",
      "-XMP:DateTimeOriginal",
      "-XMP:CreateDate",
      "-GPSLatitude",
      "-GPSLongitude",
      "-ImageDescription",
      "-XMP:Description",
      "-FileType",
      "-MIMEType",
      "-ImageWidth",
      "-ImageHeight",
      filePath,
    ],
    { encoding: "utf8", timeout: 15000 }
  );
  const arr = JSON.parse(out);
  const rec = arr[0] || {};

  const dateTimeOriginal = rec.DateTimeOriginal || null;
  const createDate = rec.CreateDate || null;
  const offsetRaw =
    rec.OffsetTimeOriginal ||
    rec.OffsetTimeDigitized ||
    rec.OffsetTime ||
    parseExifDateString(dateTimeOriginal)?.inlineOffset ||
    parseExifDateString(createDate)?.inlineOffset ||
    null;

  let tzOffsetMs = null;
  if (offsetRaw) {
    try {
      tzOffsetMs = parseFixedTzOffsetMs(offsetRaw);
    } catch {
      tzOffsetMs = null;
    }
  }

  const lat = typeof rec.GPSLatitude === "number" && Number.isFinite(rec.GPSLatitude) ? rec.GPSLatitude : null;
  const lng = typeof rec.GPSLongitude === "number" && Number.isFinite(rec.GPSLongitude) ? rec.GPSLongitude : null;

  return {
    fileType: rec.FileType || null,
    mimeType: rec.MIMEType || null,
    width: rec.ImageWidth || null,
    height: rec.ImageHeight || null,
    dateTimeOriginal,
    createDate,
    parsedDateTime: parseExifDateString(dateTimeOriginal) || parseExifDateString(createDate),
    offsetTimeOriginal: rec.OffsetTimeOriginal || null,
    offsetTimeDigitized: rec.OffsetTimeDigitized || null,
    offsetTime: rec.OffsetTime || null,
    effectiveOffset: offsetRaw,
    tzOffsetMs,
    hasGps: lat != null && lng != null,
    lat,
    lng,
    description: rec.Description || rec.ImageDescription || "",
  };
}

/**
 * Rewrite EXIF/XMP date, time, timezone offset (and optionally description / GPS) in-place.
 */
export function writeExif(
  filePath,
  {
    year = null,
    month = null,
    day = null,
    hour24 = null,
    minute = null,
    second = 0,
    tzOffsetMs = null,
    description = undefined,
    writeGps = false,
    removeGps = false,
    lat = null,
    lng = null,
  }
) {
  const bin = findExiftool();
  const args = ["-overwrite_original", "-P"];

  let dtStr = null;
  let offStr = tzOffsetMs != null ? formatExifOffset(tzOffsetMs) : null;
  if (year != null && month != null && day != null && hour24 != null && minute != null) {
    dtStr = `${year}:${pad2(month)}:${pad2(day)} ${pad2(hour24)}:${pad2(minute)}:${pad2(second)}`;
    args.push(
      `-EXIF:DateTimeOriginal=${dtStr}`,
      `-EXIF:CreateDate=${dtStr}`,
      `-EXIF:ModifyDate=${dtStr}`
    );
    if (offStr) {
      args.push(
        `-EXIF:OffsetTimeOriginal=${offStr}`,
        `-EXIF:OffsetTimeDigitized=${offStr}`,
        `-EXIF:OffsetTime=${offStr}`,
        `-XMP:DateTimeOriginal=${dtStr}${offStr}`,
        `-XMP:CreateDate=${dtStr}${offStr}`
      );
    } else {
      args.push(`-XMP:DateTimeOriginal=${dtStr}`, `-XMP:CreateDate=${dtStr}`);
    }
  }

  if (description !== undefined) {
    args.push(
      "-charset",
      "iptc=UTF8",
      "-IPTC:CodedCharacterSet=UTF8",
      `-EXIF:ImageDescription=${description}`,
      `-XMP:Description=${description}`,
      `-IPTC:Caption-Abstract=${description}`
    );
  }

  if (removeGps) {
    args.push("-GPS:All=", "-XMP:GPSLatitude=", "-XMP:GPSLongitude=");
  } else if (
    writeGps &&
    typeof lat === "number" &&
    typeof lng === "number" &&
    Number.isFinite(lat) &&
    Number.isFinite(lng)
  ) {
    args.push(
      `-GPSLatitude=${Math.abs(lat)}`,
      `-GPSLatitudeRef=${lat >= 0 ? "N" : "S"}`,
      `-GPSLongitude=${Math.abs(lng)}`,
      `-GPSLongitudeRef=${lng >= 0 ? "E" : "W"}`
    );
  }

  args.push(filePath);
  const stdout = execFileSync(bin, args, { encoding: "utf8", timeout: 20000 });
  return {
    exifDateTime: dtStr,
    exifOffset: offStr,
    output: stdout.trim(),
  };
}

function haversineMeters(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const toRad = x => (x * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lng2 - lng1);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

function parseDetailedExifRecord(rec, fallbackPath) {
  const filePath = rec.SourceFile ? path.resolve(rec.SourceFile) : path.resolve(fallbackPath);
  const fileType = rec["File:FileType"] || null;
  const mimeType = rec["File:MIMEType"] || null;
  const isVideo =
    /^(MOV|MP4|M4V|3GP|AVI|MKV|WEBM)$/i.test(String(fileType || "")) ||
    String(mimeType || "").startsWith("video/");

  let exifTagCount = 0;
  let quickTimeTagCount = 0;
  let xmpTagCount = 0;
  for (const k of Object.keys(rec)) {
    const colon = k.indexOf(":");
    if (colon <= 0) continue;
    const grp = k.slice(0, colon);
    if (grp === "IFD0" || grp === "ExifIFD" || grp === "GPS" || grp === "InteropIFD") {
      exifTagCount++;
    } else if (grp === "QuickTime" || grp === "Keys" || grp === "UserData") {
      quickTimeTagCount++;
    } else if (grp === "XMP" || grp.startsWith("XMP-")) {
      xmpTagCount++;
    }
  }

  const make = rec["IFD0:Make"] || rec["Keys:Make"] || rec["QuickTime:Make"] || null;
  const model = rec["IFD0:Model"] || rec["Keys:Model"] || rec["QuickTime:Model"] || null;

  let dateTimeOriginal = null;
  let dateSource = null;
  if (isVideo) {
    if (rec["Keys:CreationDate"]) {
      dateTimeOriginal = String(rec["Keys:CreationDate"]);
      dateSource = "Keys:CreationDate";
    } else if (rec["QuickTime:CreateDate"] && !String(rec["QuickTime:CreateDate"]).startsWith("0000")) {
      dateTimeOriginal = String(rec["QuickTime:CreateDate"]);
      dateSource = "QuickTime:CreateDate";
    } else if (rec["ExifIFD:DateTimeOriginal"]) {
      dateTimeOriginal = String(rec["ExifIFD:DateTimeOriginal"]);
      dateSource = "ExifIFD:DateTimeOriginal";
    }
  } else {
    if (rec["ExifIFD:DateTimeOriginal"]) {
      dateTimeOriginal = String(rec["ExifIFD:DateTimeOriginal"]);
      dateSource = "ExifIFD:DateTimeOriginal";
    } else if (rec["XMP:DateTimeOriginal"] || rec["XMP-exif:DateTimeOriginal"]) {
      dateTimeOriginal = String(rec["XMP:DateTimeOriginal"] || rec["XMP-exif:DateTimeOriginal"]);
      dateSource = "XMP:DateTimeOriginal";
    } else if (rec["ExifIFD:CreateDate"]) {
      dateTimeOriginal = String(rec["ExifIFD:CreateDate"]);
      dateSource = "ExifIFD:CreateDate";
    } else if (rec["XMP:CreateDate"] || rec["XMP-xmp:CreateDate"]) {
      dateTimeOriginal = String(rec["XMP:CreateDate"] || rec["XMP-xmp:CreateDate"]);
      dateSource = "XMP:CreateDate";
    }
  }

  const createDate = rec["ExifIFD:CreateDate"] || rec["QuickTime:CreateDate"] || null;
  const parsedDateTime = parseExifDateString(dateTimeOriginal) || parseExifDateString(createDate);

  const offsetRaw =
    rec["ExifIFD:OffsetTimeOriginal"] ||
    rec["ExifIFD:OffsetTimeDigitized"] ||
    rec["ExifIFD:OffsetTime"] ||
    parsedDateTime?.inlineOffset ||
    null;

  let tzOffsetMs = null;
  if (offsetRaw) {
    try {
      tzOffsetMs = parseFixedTzOffsetMs(offsetRaw);
    } catch {
      tzOffsetMs = null;
    }
  }

  const rawLat = rec["GPS:GPSLatitude"] ?? rec["Composite:GPSLatitude"];
  const rawLng = rec["GPS:GPSLongitude"] ?? rec["Composite:GPSLongitude"];
  const lat = typeof rawLat === "number" && Number.isFinite(rawLat) ? rawLat : null;
  const lng = typeof rawLng === "number" && Number.isFinite(rawLng) ? rawLng : null;

  const description = String(
    rec["XMP:Description"] ||
      rec["XMP-dc:Description"] ||
      rec["IFD0:ImageDescription"] ||
      rec["IPTC:Caption-Abstract"] ||
      rec["Keys:Description"] ||
      ""
  );

  return {
    filePath,
    fileType,
    mimeType,
    fileSize: typeof rec["System:FileSize"] === "number" ? rec["System:FileSize"] : null,
    isVideo,
    width: rec["File:ImageWidth"] || rec["Composite:ImageSize"] || rec["QuickTime:ImageWidth"] || null,
    height: rec["File:ImageHeight"] || rec["QuickTime:ImageHeight"] || null,
    exifTagCount,
    quickTimeTagCount,
    xmpTagCount,
    make: make ? String(make) : null,
    model: model ? String(model) : null,
    dateTimeOriginal,
    dateSource,
    createDate: createDate ? String(createDate) : null,
    parsedDateTime,
    effectiveOffset: offsetRaw ? String(offsetRaw) : null,
    tzOffsetMs,
    hasGps: lat != null && lng != null,
    lat,
    lng,
    description,
    warning: rec["ExifTool:Warning"] ? String(rec["ExifTool:Warning"]) : null,
    error: rec["ExifTool:Error"] ? String(rec["ExifTool:Error"]) : null,
  };
}

/**
 * Inspect detailed EXIF/QuickTime/XMP metadata for a batch of local files using minimal exiftool invocations.
 * Returns a Map<resolvedFilePath, detailedExif>.
 */
export function inspectExifBatch(filePaths, { chunkSize = 40 } = {}) {
  const bin = findExiftool();
  const resolvedPaths = [...new Set((filePaths || []).filter(Boolean).map(p => path.resolve(p)))];
  const byPath = new Map();

  for (let i = 0; i < resolvedPaths.length; i += chunkSize) {
    const chunk = resolvedPaths.slice(i, i + chunkSize);
    const existing = chunk.filter(p => fs.existsSync(p));
    for (const p of chunk) {
      if (!fs.existsSync(p)) {
        byPath.set(p, {
          filePath: p,
          error: "file not found on disk",
          exifTagCount: 0,
          quickTimeTagCount: 0,
          xmpTagCount: 0,
          hasGps: false,
        });
      }
    }
    if (!existing.length) continue;

    let stdout = "";
    try {
      stdout = execFileSync(bin, ["-j", "-n", "-G1", ...existing], {
        encoding: "utf8",
        timeout: 30000,
        maxBuffer: 32 * 1024 * 1024,
      });
    } catch (e) {
      // exiftool exits 1 when one file in a batch has a minor error, while still printing valid JSON to stdout
      if (e?.stdout && String(e.stdout).trim().startsWith("[")) {
        stdout = String(e.stdout);
      } else {
        for (const p of existing) {
          byPath.set(p, {
            filePath: p,
            error: String(e?.message || e),
            exifTagCount: 0,
            quickTimeTagCount: 0,
            xmpTagCount: 0,
            hasGps: false,
          });
        }
        continue;
      }
    }

    let records = [];
    try {
      records = JSON.parse(stdout);
    } catch (e) {
      for (const p of existing) {
        byPath.set(p, {
          filePath: p,
          error: `exiftool JSON parse error: ${String(e.message || e)}`,
          exifTagCount: 0,
          quickTimeTagCount: 0,
          xmpTagCount: 0,
          hasGps: false,
        });
      }
      continue;
    }

    for (const rec of records) {
      const parsed = parseDetailedExifRecord(rec, rec.SourceFile || existing[0]);
      byPath.set(parsed.filePath, parsed);
    }
  }

  return byPath;
}

export function inspectExifDetailed(filePath) {
  const resolved = path.resolve(filePath);
  const m = inspectExifBatch([resolved]);
  return m.get(resolved);
}

function isLikelyCameraFile(filename, fileType) {
  const base = path.basename(String(filename || ""));
  if (/^(IMG_|PXL_|DSC|MVIMG_|DJI_|VID_|MOV_)/i.test(base)) return true;
  if (/^(HEIC|HEIF|DNG|CR2|CR3|NEF|ARW|RAF|ORF|RW2)$/i.test(String(fileType || ""))) return true;
  return false;
}

function formatWallMs(ms) {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())} ${pad2(
    d.getUTCHours()
  )}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}`;
}

/**
 * Pure helper: evaluate whether EXIF metadata was preserved or lost on a downloaded file,
 * cross-checking against Google Photos fDcn4b metadata when provided.
 *
 * Returns status in: "ok" | "warning" | "no_exif" | "lost" | "error"
 */
export function evaluateExifIntegrity(exif, googleMeta = null, { filename = null } = {}) {
  if (!exif || exif.error) {
    return {
      status: "error",
      exifPresent: false,
      expectedCameraExif: Boolean(googleMeta?.hasCameraGps),
      issues: ["EXIFTOOL_ERROR"],
      notes: [],
      detail: exif?.error || "missing exif record",
    };
  }

  const name = filename || googleMeta?.name || path.basename(exif.filePath || "");
  const expectedCameraExif = Boolean(
    googleMeta?.hasCameraGps || isLikelyCameraFile(name, exif.fileType)
  );
  const metaTagCount = exif.isVideo ? exif.quickTimeTagCount : exif.exifTagCount;
  const hasCoreExif =
    metaTagCount > 0 &&
    Boolean(exif.parsedDateTime || exif.make || exif.model || exif.hasGps);

  const lostIssues = [];
  const warnings = [];
  const notes = [];
  let dateDeltaSec = null;
  let gpsDeltaMeters = null;

  // 1. Camera GPS loss check (strongest signal: Google Photos knows camera EXIF had GPS)
  if (googleMeta?.hasCameraGps) {
    if (!exif.hasGps) {
      lostIssues.push("CAMERA_GPS_LOST");
    } else if (typeof googleMeta.lat === "number" && typeof googleMeta.lng === "number") {
      gpsDeltaMeters = Math.round(
        haversineMeters(exif.lat, exif.lng, googleMeta.lat, googleMeta.lng)
      );
      if (gpsDeltaMeters > 100) {
        warnings.push("GPS_MISMATCH");
      }
    }
  } else if (googleMeta?.locationLat != null && !exif.hasGps) {
    notes.push("MANUAL_LOCATION_NOT_IN_EXIF");
  }

  // 2. Core EXIF presence check
  if (!hasCoreExif) {
    if (expectedCameraExif) {
      lostIssues.push("EXIF_STRIPPED");
    }
  } else if (expectedCameraExif && !exif.parsedDateTime) {
    lostIssues.push("DATETIME_LOST");
  }

  // 3. DateTime & timezone consistency against Google Photos metadata
  if (exif.parsedDateTime && typeof googleMeta?.ts === "number") {
    const p = exif.parsedDateTime;
    const exifWallMs = Date.UTC(p.year, p.month - 1, p.day, p.hour24, p.minute, p.second);
    const gpOffset = typeof googleMeta.tzOffsetMs === "number" ? googleMeta.tzOffsetMs : 0;
    const gpWallMs = googleMeta.ts + gpOffset;

    let diffSec = Math.round((exifWallMs - gpWallMs) / 1000);
    // QuickTime:CreateDate is conventionally stored in UTC without offset
    if (exif.isVideo && exif.dateSource === "QuickTime:CreateDate" && !p.inlineOffset) {
      const utcDiffSec = Math.round((exifWallMs - googleMeta.ts) / 1000);
      if (Math.abs(utcDiffSec) < Math.abs(diffSec)) {
        diffSec = utcDiffSec;
      }
    }
    dateDeltaSec = diffSec;
    if (Math.abs(diffSec) > 120) {
      warnings.push("DATETIME_MISMATCH_WITH_GPHOTOS");
    }

    if (typeof googleMeta.tzOffsetMs === "number") {
      if (exif.tzOffsetMs != null && exif.tzOffsetMs !== googleMeta.tzOffsetMs) {
        warnings.push("TZ_OFFSET_MISMATCH");
      } else if (!exif.isVideo && exif.tzOffsetMs == null) {
        notes.push("TZ_OFFSET_MISSING");
      }
    }
  }

  // 4. Description difference note (Google Photos web descriptions are not always written into original bytes)
  if (
    googleMeta?.description &&
    googleMeta.description.trim() &&
    googleMeta.description.trim() !== String(exif.description || "").trim()
  ) {
    notes.push("DESCRIPTION_NOT_IN_EXIF");
  }

  if (exif.warning) {
    warnings.push("EXIFTOOL_WARNING");
  }

  let status;
  let issues;
  if (lostIssues.length > 0) {
    status = "lost";
    issues = [...lostIssues, ...warnings];
  } else if (!hasCoreExif) {
    status = "no_exif";
    issues = ["NO_EXIF_METADATA", ...warnings];
  } else if (warnings.length > 0) {
    status = "warning";
    issues = warnings;
  } else {
    status = "ok";
    issues = [];
  }

  const gpWallFormatted =
    typeof googleMeta?.ts === "number"
      ? formatWallMs(googleMeta.ts + (typeof googleMeta.tzOffsetMs === "number" ? googleMeta.tzOffsetMs : 0))
      : null;

  return {
    status,
    exifPresent: hasCoreExif,
    expectedCameraExif,
    exifTagCount: exif.exifTagCount,
    quickTimeTagCount: exif.quickTimeTagCount,
    make: exif.make,
    model: exif.model,
    dateTimeOriginal: exif.dateTimeOriginal,
    tzOffset: exif.effectiveOffset,
    hasGps: exif.hasGps,
    gphotosWallTime: gpWallFormatted,
    gphotosTzOffsetMs: typeof googleMeta?.tzOffsetMs === "number" ? googleMeta.tzOffsetMs : null,
    dateDeltaSec,
    gpsDeltaMeters,
    issues,
    notes,
    warning: exif.warning || null,
  };
}
