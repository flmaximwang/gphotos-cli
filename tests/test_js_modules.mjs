/**
 * test_js_modules.mjs — unit tests for the migrated Google Photos JS modules.
 *
 * Run with:  node --test tests/test_js_modules.mjs
 *
 * These tests exercise the pure (browser-free) helpers: config loading & privacy
 * defaults, resident-area polygon matching, trip/daily/timeless planning, 8h GPS
 * backfill, timezone resolution, EXIF format/integrity checks, and the
 * `edit --auto-location` planner.
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const JS_DIR = path.resolve(HERE, "..", "src", "gphotos_cli", "js");

const load = rel => import(pathToFileURL(path.join(JS_DIR, rel)).href);

const configMod = await load("lib/config.mjs");
const tripMod = await load("lib/trip.mjs");
const tzMod = await load("lib/tz.mjs");
const exifMod = await load("lib/exif.mjs");
const geocodeMod = await load("lib/geocode.mjs");
const motionMod = await load("lib/motionphoto.mjs");
const editMod = await load("edit.mjs");

const {
  DEFAULT_STATE_DIR,
  DEFAULT_THUMB_DIR,
  DEFAULT_RESIDENT_AREAS,
  DEFAULT_DAILY_PREFIX,
  DEFAULT_TIMELESS_ALBUM,
  DEFAULT_BACKFILL_MAX_HOURS,
  loadConfig,
  parseAnchor,
  distanceToAnchor,
  meters,
  parseRatingFromAlbum,
  isRatingAlbum,
} = configMod;

const {
  pointInPolygon,
  matchResidentArea,
  extractPhotoLocation,
  formatLocalDateDot,
  planLocationBackfill,
  planTripAssignments,
  inferInitialStay,
  parseDatedTripAlbumTitle,
} = tripMod;

const {
  formatTzOffset,
  formatExifOffset,
  parseFixedTzOffsetMs,
  offsetMsAtInstant,
  parseTzSpec,
  resolveLocationTimezone,
} = tzMod;

const { detectMediaFormat, normalizeFilenameForBuffer, evaluateExifIntegrity } = exifMod;

const {
  hasExistingLocation,
  computeBackfillSpan,
  planAutoLocation,
} = editMod;

const HOUR = 3600 * 1000;

function tmpState(files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gphotos-js-test-"));
  for (const [name, data] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), JSON.stringify(data));
  }
  return dir;
}

// ---------------------------------------------------------------------------
// config.mjs — privacy-safe defaults & backwards-compatible loading
// ---------------------------------------------------------------------------

test("config: defaults are privacy-safe (no hardcoded personal paths)", () => {
  const expectedState = process.env.GPHOTOS_STATE_DIR || path.join(os.homedir(), ".config", "gphotos");
  assert.equal(DEFAULT_STATE_DIR, expectedState);
  assert.equal(
    DEFAULT_THUMB_DIR,
    process.env.GPHOTOS_THUMB_DIR || path.join(expectedState, "thumbs")
  );
  assert.equal(path.basename(DEFAULT_STATE_DIR), "gphotos");
  assert.equal(path.basename(DEFAULT_THUMB_DIR), "thumbs");
});

test("privacy: no forbidden personal tokens or hardcoded user paths in src/gphotos_cli/js", () => {
  const forbidden = [
    /\/Users\/[a-zA-Z0-9._-]+/,
    /AIza[0-9A-Za-z_-]{20}/,
    /sk-[0-9A-Za-z]{20}/,
    /BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY/,
  ];
  const files = [];
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".mjs")) files.push(full);
    }
  };
  walk(JS_DIR);
  assert.ok(files.length >= 18, `expected migrated modules, found ${files.length}`);
  for (const file of files) {
    const text = fs.readFileSync(file, "utf8");
    for (const re of forbidden) {
      assert.ok(!re.test(text), `${file} contains forbidden token ${re}`);
    }
  }
});

test("config: no default resident areas and empty anchor by default", () => {
  assert.deepEqual(DEFAULT_RESIDENT_AREAS, []);
  const dir = tmpState();
  const { config } = loadConfig({}, dir);
  assert.equal(config.anchor, null);
  assert.equal(config.anchorConfigured, false);
  assert.deepEqual(config.residentAreas, []);
  assert.equal(config.dailyAlbumPrefix, DEFAULT_DAILY_PREFIX);
  assert.equal(config.timelessAlbum, DEFAULT_TIMELESS_ALBUM);
  assert.equal(config.locationBackfillMaxHours, DEFAULT_BACKFILL_MAX_HOURS);
  assert.equal(config.locationBackfillMaxHours, 8);
  assert.equal(config.thumbDir, path.join(dir, "thumbs"));
});

test("config: parseAnchor accepts pairs, arrays and objects; rejects junk", () => {
  assert.deepEqual(parseAnchor("31.5,121.5"), [31.5, 121.5]);
  assert.deepEqual(parseAnchor("31.5 121.5"), [31.5, 121.5]);
  assert.deepEqual(parseAnchor([31.5, 121.5]), [31.5, 121.5]);
  assert.deepEqual(parseAnchor({ lat: 31.5, lng: 121.5 }), [31.5, 121.5]);
  assert.equal(parseAnchor(""), null);
  assert.equal(parseAnchor(null), null);
  assert.equal(parseAnchor("not-a-coordinate"), null);
  assert.equal(parseAnchor("91,0"), null);
  assert.equal(parseAnchor("0,181"), null);
});

test("config: distanceToAnchor returns null without an anchor", () => {
  assert.equal(distanceToAnchor(null, 10, 20), null);
  assert.equal(distanceToAnchor([10, 20], 10, 20), 0);
  const d = distanceToAnchor([0, 0], 0, 1);
  assert.ok(d > 111000 && d < 111300, `expected ~111km, got ${d}`);
  assert.equal(meters(0, 0, 0, 0), 0);
});

test("config: reads legacy gphotos_lab.config.json when modern file is absent", () => {
  const dir = tmpState({
    "gphotos_lab.config.json": {
      dailyPrefix: "出行",
      backfillMaxHours: 10,
      anchor: "10.5,20.5",
      residentAreas: [{ name: "Example District", keywords: ["Example District"] }],
    },
  });
  const { config, paths } = loadConfig({}, dir);
  assert.equal(paths.configPath, path.join(dir, "gphotos_lab.config.json"));
  assert.equal(config.dailyAlbumPrefix, "出行");
  assert.equal(config.locationBackfillMaxHours, 10);
  assert.deepEqual(config.anchor, [10.5, 20.5]);
  assert.equal(config.anchorConfigured, true);
  assert.equal(config.residentAreas.length, 1);
  assert.equal(config.residentAreas[0].name, "Example District");
});

test("config: prefers config.json over the legacy filename", () => {
  const dir = tmpState({
    "config.json": { dailyAlbumPrefix: "新前缀" },
    "gphotos_lab.config.json": { dailyAlbumPrefix: "旧前缀" },
  });
  const { config, paths } = loadConfig({}, dir);
  assert.equal(paths.configPath, path.join(dir, "config.json"));
  assert.equal(config.dailyAlbumPrefix, "新前缀");
});

test("config: accepts both dailyAlbumPrefix and legacy dailyPrefix keys", () => {
  const modern = loadConfig({}, tmpState({ "config.json": { dailyAlbumPrefix: "现代" } }));
  const legacy = loadConfig({}, tmpState({ "config.json": { dailyPrefix: "旧版" } }));
  assert.equal(modern.config.dailyAlbumPrefix, "现代");
  assert.equal(legacy.config.dailyAlbumPrefix, "旧版");
});

test("config: accepts backfillMaxHours and locationBackfillMaxHours, CLI overrides file", () => {
  const fileShort = loadConfig({}, tmpState({ "config.json": { backfillMaxHours: 12 } }));
  assert.equal(fileShort.config.locationBackfillMaxHours, 12);
  const fileLong = loadConfig(
    {},
    tmpState({ "config.json": { locationBackfillMaxHours: 6 } })
  );
  assert.equal(fileLong.config.locationBackfillMaxHours, 6);
  const cliWins = loadConfig(
    { locationBackfillMaxHours: 2 },
    tmpState({ "config.json": { locationBackfillMaxHours: 6 } })
  );
  assert.equal(cliWins.config.locationBackfillMaxHours, 2);
});

test("config: ignored.json and trip_state.json legacy fallbacks", () => {
  const dir = tmpState({
    "gphotos_lab_ignored.json": { keys: { KEY_A: { at: 1 } } },
    "gphotos_trip_state.json": { albumTitle: "Example District-2024.01.01" },
  });
  const { ignoredKeys, paths, config } = loadConfig({}, dir);
  assert.equal(paths.ignoredPath, path.join(dir, "gphotos_lab_ignored.json"));
  assert.equal(paths.tripStatePath, path.join(dir, "gphotos_trip_state.json"));
  assert.ok(ignoredKeys.has("KEY_A"));
  assert.equal(config.anchor, null);
});

test("config: thumbDir precedence (runCfg > fileCfg > default)", () => {
  const dir = tmpState({ "config.json": { thumbDir: path.join("custom", "file-thumbs") } });
  assert.equal(loadConfig({}, dir).config.thumbDir, path.join("custom", "file-thumbs"));
  assert.equal(
    loadConfig({ thumbDir: "/tmp/run-thumbs" }, dir).config.thumbDir,
    "/tmp/run-thumbs"
  );
  assert.equal(loadConfig({}, dir).paths.stateDir, dir);
});

test("config: parseRatingFromAlbum and isRatingAlbum", () => {
  assert.equal(parseRatingFromAlbum("⭐️⭐️⭐️"), 3);
  assert.equal(parseRatingFromAlbum("⭐⭐⭐⭐⭐"), 5);
  assert.equal(parseRatingFromAlbum("日常-2024.01.01"), null);
  assert.equal(isRatingAlbum("⭐⭐"), true);
  assert.equal(isRatingAlbum("📌肖像"), false);
});

// ---------------------------------------------------------------------------
// trip.mjs — geometry, resident areas, stay continuity, timeless keepsakes
// ---------------------------------------------------------------------------

test("trip: pointInPolygon handles inside/outside and malformed polygons", () => {
  const square = [
    [0, 0],
    [0, 2],
    [2, 2],
    [2, 0],
  ];
  assert.equal(pointInPolygon(1, 1, square), true);
  assert.equal(pointInPolygon(3, 3, square), false);
  assert.equal(pointInPolygon(1, 1, null), false);
  assert.equal(pointInPolygon(1, 1, [[0, 0], [1, 1]]), false);
});

test("trip: matchResidentArea supports polygon, bbox, radius and keywords", () => {
  const polygonArea = {
    name: "Example District",
    polygon: [
      [0, 0],
      [0, 2],
      [2, 2],
      [2, 0],
    ],
  };
  assert.deepEqual(matchResidentArea({ lat: 1, lng: 1, hasLocation: true }, [polygonArea]), {
    isResident: true,
    areaName: "Example District",
    matchedBy: "polygon",
  });

  const bboxArea = { name: "Box", bbox: [0, 0, 1, 1] };
  assert.equal(
    matchResidentArea({ lat: 0.5, lng: 0.5, hasLocation: true }, [bboxArea]).matchedBy,
    "bbox"
  );

  const radiusArea = { name: "Radius", lat: 10, lng: 10, radiusMeters: 500 };
  assert.equal(
    matchResidentArea({ lat: 10.001, lng: 10.001, hasLocation: true }, [radiusArea]).matchedBy,
    "radius"
  );
  assert.equal(
    matchResidentArea({ lat: 12, lng: 12, hasLocation: true }, [radiusArea]).isResident,
    false
  );

  const keywordArea = { name: "Example District", keywords: ["example district"] };
  const keywordLoc = {
    lat: null,
    lng: null,
    locationName: "Example District",
    hasLocation: true,
  };
  assert.equal(matchResidentArea(keywordLoc, [keywordArea]).matchedBy, "keyword");
  // String areas fall back to name keywords (legacy config shape)
  assert.equal(matchResidentArea(keywordLoc, ["Example District"]).matchedBy, "keyword");
});

test("trip: empty residentAreas means nothing is resident; no-location is null", () => {
  const loc = { lat: 10, lng: 10, locationName: "Anywhere", hasLocation: true };
  assert.deepEqual(matchResidentArea(loc), {
    isResident: false,
    areaName: null,
    matchedBy: null,
  });
  assert.equal(matchResidentArea(loc, []).isResident, false);
  assert.equal(
    matchResidentArea({ hasLocation: false, lat: null, lng: null }).isResident,
    null
  );
});

test("trip: formatLocalDateDot and parseDatedTripAlbumTitle", () => {
  const ts = Date.UTC(2024, 0, 1, 2, 0, 0); // 10:00 in +08:00
  assert.equal(formatLocalDateDot(ts, 8 * HOUR), "2024.01.01");
  assert.deepEqual(parseDatedTripAlbumTitle("大阪-2024.03.05"), {
    title: "大阪-2024.03.05",
    placeLabel: "大阪",
    startDate: "2024.03.05",
  });
  assert.equal(parseDatedTripAlbumTitle("📌肖像"), null);
});

test("trip: planLocationBackfill matches within 8h and rejects beyond", () => {
  const t0 = Date.UTC(2024, 5, 1, 0, 0, 0);
  const anchor = { key: "gps", ts: t0, lat: 1, lng: 2, locationName: "Example Spot" };

  const near = planLocationBackfill([{ key: "a", ts: t0 + 1 * HOUR }], [anchor]);
  assert.equal(near.get("a").status, "backfill");
  assert.equal(near.get("a").sourceKey, "gps");
  assert.equal(near.get("a").deltaMinutes, 60);
  assert.equal(near.get("a").inferredLat, 1);
  assert.equal(near.get("a").maxHours, 8);

  const exact = planLocationBackfill([{ key: "b", ts: t0 + 8 * HOUR }], [anchor]);
  assert.equal(exact.get("b").status, "backfill");

  const far = planLocationBackfill([{ key: "c", ts: t0 + 8 * HOUR + 60 * 1000 }], [anchor]);
  assert.equal(far.get("c").status, "no_nearby_gps");

  const backward = planLocationBackfill([{ key: "d", ts: t0 - 2 * HOUR }], [anchor]);
  assert.equal(backward.get("d").status, "backfill");

  const own = planLocationBackfill(
    [{ key: "e", ts: t0, lat: 5, lng: 5 }],
    [anchor]
  );
  assert.equal(own.has("e"), false, "photos with their own location are skipped");

  const strict = planLocationBackfill([{ key: "f", ts: t0 + 3 * HOUR }], [anchor], {
    maxHours: 2,
  });
  assert.equal(strict.get("f").status, "no_nearby_gps");
});

test("trip: continuous stay keeps one album across days; timeless photo does not break it", () => {
  const area = {
    name: "Example District",
    polygon: [
      [0.9, 0.9],
      [0.9, 1.1],
      [1.1, 1.1],
      [1.1, 0.9],
    ],
  };
  const at = (key, day, extra = {}) => ({
    key,
    ts: Date.UTC(2024, 0, day, 2, 0, 0),
    lat: 1.0,
    lng: 1.0,
    hasLocation: true,
    ...extra,
  });
  const items = [
    at("p1", 1),
    {
      key: "keep",
      ts: Date.UTC(2024, 0, 1, 8, 0, 0),
      lat: null,
      lng: null,
      hasLocation: false,
    },
    at("p2", 2),
    at("p3", 3),
  ];

  const { assignments } = planTripAssignments(items, [], {
    residentAreas: [area],
    dailyPrefix: "日常",
    timelessAlbum: "随时随地-留念",
  });

  assert.equal(assignments.get("p1").album, "日常-2024.01.01");
  assert.equal(assignments.get("p1").kind, "daily");
  assert.equal(assignments.get("p1").isResident, true);
  assert.equal(assignments.get("p2").album, "日常-2024.01.01");
  assert.equal(assignments.get("p2").continuedStay, true);
  assert.equal(assignments.get("p3").album, "日常-2024.01.01");
  assert.equal(assignments.get("keep").album, "随时随地-留念");
  assert.equal(assignments.get("keep").kind, "timeless");
  assert.equal(assignments.get("keep").locationSource, "none");
});

test("trip: non-resident trips create place-dated albums; a location change starts a new stay", () => {
  const t0 = Date.UTC(2024, 2, 1, 2, 0, 0);
  const items = [
    { key: "t1", ts: t0, locationName: "Osaka", hasLocation: true },
    { key: "t2", ts: t0 + 24 * HOUR, locationName: "Osaka", hasLocation: true },
    { key: "t3", ts: t0 + 48 * HOUR, locationName: "Kyoto", hasLocation: true },
  ];
  const { assignments } = planTripAssignments(items, [], { residentAreas: [] });

  const a1 = assignments.get("t1");
  assert.equal(a1.kind, "trip");
  assert.equal(a1.isResident, false);
  assert.equal(a1.album, `${a1.placeLabel}-2024.03.01`);

  const a2 = assignments.get("t2");
  assert.equal(a2.album, a1.album);
  assert.equal(a2.continuedStay, true);

  const a3 = assignments.get("t3");
  assert.equal(a3.continuedStay, false);
  assert.notEqual(a3.album, a1.album);
});

test("trip: photoless locations fall back to 随时随地-留念", () => {
  const { assignments } = planTripAssignments(
    [{ key: "n1", ts: Date.UTC(2024, 0, 1), hasLocation: false, lat: null, lng: null }],
    []
  );
  assert.equal(assignments.get("n1").album, DEFAULT_TIMELESS_ALBUM);
  assert.equal(assignments.get("n1").reason, "no_location_within_8h");
});

test("trip: inferInitialStay reads trip state and existing dated albums", () => {
  const state = {
    albumTitle: "日常-2024.01.01",
    startDate: "2024.01.01",
    placeKey: "__RESIDENT__",
    placeLabel: "日常",
    isResident: true,
  };
  assert.equal(inferInitialStay([], state).source, "trip_state");
  const fromAlbums = inferInitialStay(
    [{ title: "大阪-2024.03.05" }, { title: "大阪-2024.03.01" }],
    null
  );
  assert.equal(fromAlbums.startDate, "2024.03.05");
  assert.equal(fromAlbums.albumTitle, "大阪-2024.03.05");
  assert.equal(inferInitialStay([], null), null);
});

test("trip: extractPhotoLocation normalizes lat/lng/name", () => {
  assert.deepEqual(extractPhotoLocation({ lat: 1, lng: 2 }), {
    lat: 1,
    lng: 2,
    locationName: null,
    locationHierarchy: [],
    hasLocation: true,
  });
  assert.equal(extractPhotoLocation({}).hasLocation, false);
  assert.equal(extractPhotoLocation({ locationName: "X" }).hasLocation, true);
});

// ---------------------------------------------------------------------------
// tz.mjs — offsets, specs, DST, location resolution
// ---------------------------------------------------------------------------

test("tz: offset formatting and parsing", () => {
  assert.equal(formatTzOffset(8 * HOUR), "GMT+08:00");
  assert.equal(formatTzOffset(-7 * HOUR), "GMT-07:00");
  assert.equal(formatTzOffset(null), null);
  assert.equal(formatExifOffset(8 * HOUR), "+08:00");
  assert.equal(formatExifOffset(-7 * HOUR), "-07:00");
  assert.equal(parseFixedTzOffsetMs("+08:00"), 8 * HOUR);
  assert.equal(parseFixedTzOffsetMs("Z"), 0);
  assert.equal(parseFixedTzOffsetMs("GMT-07:00"), -7 * HOUR);
  assert.equal(parseFixedTzOffsetMs("nonsense"), null);
  assert.throws(() => parseFixedTzOffsetMs("+15:00"), /out of range/);
});

test("tz: parseTzSpec modes", () => {
  assert.deepEqual(parseTzSpec("auto"), { mode: "auto" });
  assert.deepEqual(parseTzSpec("location"), { mode: "auto" });
  assert.deepEqual(parseTzSpec("keep"), { mode: "keep" });
  assert.deepEqual(parseTzSpec("+08:00"), { mode: "fixed", offsetMs: 8 * HOUR });
  assert.deepEqual(parseTzSpec("Asia/Shanghai"), { mode: "iana", ianaTz: "Asia/Shanghai" });
  assert.throws(() => parseTzSpec("Mars/Olympus"), /invalid timezone/);
  assert.throws(() => parseTzSpec(""), /empty/);
});

test("tz: offsetMsAtInstant handles standard time and DST", () => {
  assert.equal(offsetMsAtInstant("Asia/Shanghai", Date.UTC(2024, 0, 15)), 8 * HOUR);
  assert.equal(offsetMsAtInstant("America/Los_Angeles", Date.UTC(2024, 0, 15)), -8 * HOUR);
  assert.equal(offsetMsAtInstant("America/Los_Angeles", Date.UTC(2024, 6, 15)), -7 * HOUR);
});

test("tz: resolveLocationTimezone uses country override and returns null without location", () => {
  const cn = resolveLocationTimezone({
    lat: 39.9,
    lng: 116.4,
    locationHierarchy: ["Beijing", "China"],
  });
  assert.equal(cn.ianaTz, "Asia/Shanghai");
  assert.equal(cn.offsetMs, 8 * HOUR);

  assert.equal(resolveLocationTimezone({}), null);
  assert.equal(resolveLocationTimezone({ lat: 0, lng: 0 }), null);

  const jp = resolveLocationTimezone({ lat: 35.0, lng: 135.7, locationName: "Kyoto" });
  assert.equal(jp.ianaTz, "Asia/Tokyo");
});

// ---------------------------------------------------------------------------
// exif.mjs — media sniffing and integrity evaluation
// ---------------------------------------------------------------------------

const jpegBuf = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]);
const pngBuf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const heicBuf = Buffer.from("0000ftypheic");
const webpBuf = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBP")]);
const unknownBuf = Buffer.from("hello world!!");

test("exif: detectMediaFormat identifies containers by magic bytes", () => {
  assert.equal(detectMediaFormat(jpegBuf).format, "jpeg");
  assert.equal(detectMediaFormat(jpegBuf).ext, ".jpg");
  assert.equal(detectMediaFormat(pngBuf).format, "png");
  assert.equal(detectMediaFormat(heicBuf).format, "heic");
  assert.equal(detectMediaFormat(webpBuf).format, "webp");
  assert.equal(detectMediaFormat(unknownBuf).format, "unknown");
  assert.equal(detectMediaFormat(Buffer.alloc(4)).format, "unknown");
});

test("exif: normalizeFilenameForBuffer fixes mismatched extensions", () => {
  const fixed = normalizeFilenameForBuffer("IMG_0001.jpg", heicBuf);
  assert.equal(fixed.filename, "IMG_0001.heic");
  assert.equal(fixed.renamedExt, true);
  const jpegAsJpeg = normalizeFilenameForBuffer("IMG_0002.jpeg", jpegBuf);
  assert.equal(jpegAsJpeg.filename, "IMG_0002.jpeg");
  assert.equal(jpegAsJpeg.renamedExt, false);
});

test("exif: evaluateExifIntegrity flags lost camera GPS", () => {
  const exif = {
    exifTagCount: 20,
    parsedDateTime: { year: 2024, month: 1, day: 1, hour24: 12, minute: 0, second: 0 },
    hasGps: false,
    make: "Apple",
  };
  const result = evaluateExifIntegrity(exif, { hasCameraGps: true });
  assert.equal(result.status, "lost");
  assert.ok(result.issues.includes("CAMERA_GPS_LOST"));
  assert.equal(result.exifPresent, true);
});

test("exif: evaluateExifIntegrity reports ok for matching data and errors for missing exiftool", () => {
  const ts = Date.UTC(2024, 0, 1, 12, 0, 0) - 8 * HOUR;
  const exif = {
    exifTagCount: 30,
    parsedDateTime: { year: 2024, month: 1, day: 1, hour24: 12, minute: 0, second: 0 },
    hasGps: true,
    lat: 1,
    lng: 2,
    tzOffsetMs: 8 * HOUR,
    make: "Apple",
  };
  const ok = evaluateExifIntegrity(exif, {
    hasCameraGps: true,
    lat: 1,
    lng: 2,
    ts,
    tzOffsetMs: 8 * HOUR,
  });
  assert.equal(ok.status, "ok");
  assert.deepEqual(ok.issues, []);

  const warn = evaluateExifIntegrity({ ...exif, tzOffsetMs: 0 }, {
    hasCameraGps: true,
    lat: 1,
    lng: 2,
    ts,
    tzOffsetMs: 8 * HOUR,
  });
  assert.equal(warn.status, "warning");
  assert.ok(warn.issues.includes("TZ_OFFSET_MISMATCH"));

  const missing = evaluateExifIntegrity({ exifTagCount: 0 }, null, { filename: "doc.png" });
  assert.equal(missing.status, "no_exif");

  const error = evaluateExifIntegrity({ error: "exiftool missing" }, null);
  assert.equal(error.status, "error");
  assert.ok(error.issues.includes("EXIFTOOL_ERROR"));
});

// ---------------------------------------------------------------------------
// edit.mjs — `--auto-location` planning (null anchor, 8h window, skip/force)
// ---------------------------------------------------------------------------

test("edit: hasExistingLocation respects GPS, coords and place names", () => {
  assert.equal(hasExistingLocation(null), false);
  assert.equal(hasExistingLocation({}), false);
  assert.equal(hasExistingLocation({ hasCameraGps: true }), true);
  assert.equal(hasExistingLocation({ lat: 1, lng: 2 }), true);
  assert.equal(hasExistingLocation({ locationLat: 1, locationLng: 2 }), true);
  assert.equal(hasExistingLocation({ locationName: "Example" }), true);
  assert.equal(hasExistingLocation({ locationName: "   " }), false);
});

test("edit: computeBackfillSpan pads the target window on both sides", () => {
  const span = computeBackfillSpan([{ ts: 1000 * HOUR }, { ts: 2000 * HOUR }], 8);
  assert.equal(span.windowHours, 8);
  assert.equal(span.from, 1000 * HOUR - 8 * HOUR);
  assert.equal(span.to, 2000 * HOUR + 8 * HOUR);
  assert.equal(computeBackfillSpan([{ key: "no-ts" }], 8), null);
  assert.equal(computeBackfillSpan([], 8), null);
});

test("edit: planAutoLocation skips GPS photos, flags missing timestamps and reports out-of-window", () => {
  const t0 = Date.UTC(2024, 4, 1, 0, 0, 0);
  const targets = [
    { key: "has", ts: t0, lat: 1, lng: 1 },
    { key: "near", ts: t0 + 1 * HOUR },
    { key: "far", ts: t0 + 100 * HOUR },
    { key: "nots" },
  ];
  const anchors = [{ key: "gps", ts: t0 + 1.5 * HOUR, lat: 1.5, lng: 2.5, locationName: "Example Spot" }];

  const { byKey, summary, span } = planAutoLocation(targets, anchors, {
    windowHours: 8,
    dryRun: true,
  });

  assert.equal(byKey.get("has").status, "skipped_has_gps");
  assert.equal(byKey.get("nots").status, "no_timestamp");
  assert.equal(byKey.get("far").status, "no_anchor_within_window");
  assert.equal(byKey.get("far").reason, "no_gps_anchor_within_window");

  const near = byKey.get("near");
  assert.equal(near.status, "would_backfill");
  assert.equal(near.query, "Example Spot");
  assert.equal(near.anchorKey, "gps");
  assert.equal(near.deltaMinutes, 30);
  assert.equal(near.inferredLat, 1.5);

  assert.equal(summary.total, 4);
  assert.equal(summary.skippedHasGps, 1);
  assert.equal(summary.noTimestamp, 1);
  assert.equal(summary.noAnchor, 1);
  assert.equal(summary.wouldBackfill, 1);
  assert.ok(span);

  // Non-dry-run marks matches as ready.
  const live = planAutoLocation(targets, anchors, { windowHours: 8, dryRun: false });
  assert.equal(live.byKey.get("near").status, "ready");
});

test("edit: planAutoLocation falls back to coordinates for the query and honours forceLocation", () => {
  const t0 = Date.UTC(2024, 4, 1, 0, 0, 0);
  const coordsOnly = [{ key: "gps", ts: t0, lat: 1, lng: 2 }];
  const planned = planAutoLocation([{ key: "x", ts: t0 + HOUR }], coordsOnly, {
    windowHours: 8,
    dryRun: false,
  });
  assert.equal(planned.byKey.get("x").status, "ready");
  assert.equal(planned.byKey.get("x").query, "1.000000,2.000000");

  const forced = planAutoLocation(
    [{ key: "x", ts: t0, lat: 9, lng: 9 }],
    coordsOnly,
    { windowHours: 8, dryRun: false, forceLocation: true }
  );
  assert.equal(forced.byKey.get("x").status, "ready");
  assert.equal(forced.byKey.get("x").anchorKey, "gps");

  const noAnchors = planAutoLocation([{ key: "y", ts: t0 }], [], { windowHours: 8 });
  assert.equal(noAnchors.byKey.get("y").status, "no_anchor_within_window");
  assert.equal(noAnchors.byKey.get("y").reason, "no_gps_anchors_available");
});

// ---------------------------------------------------------------------------
// geocode.mjs — coordinate parsing + Nominatim lookup
// ---------------------------------------------------------------------------

test("geocode: parseCoordinatesQuery parses valid lat,lng and rejects out-of-range", () => {
  assert.deepEqual(geocodeMod.parseCoordinatesQuery("35.6812, 139.7671"), {
    lat: 35.6812,
    lng: 139.7671,
  });
  assert.equal(geocodeMod.parseCoordinatesQuery("91.0, 10.0"), null);
  assert.equal(geocodeMod.parseCoordinatesQuery("Tokyo Tower"), null);
});

test("geocode: resolveLocationTarget handles coords and Nominatim pick selection", async () => {
  const direct = await geocodeMod.resolveLocationTarget("35.6812,139.7671");
  assert.equal(direct.ok, true);
  assert.equal(direct.source, "coordinates");
  assert.equal(direct.lat, 35.6812);

  const mockFetch = async () => ({
    ok: true,
    json: async () => [
      { lat: "35.6586", lon: "139.7454", display_name: "Tokyo Tower, Minato, Japan", address: { country_code: "jp" } },
      { lat: "35.6580", lon: "139.7450", display_name: "Tokyo Tower Station", address: { country_code: "jp" } },
    ],
  });
  const picked2 = await geocodeMod.resolveLocationTarget("Tokyo Tower", {
    pick: 2,
    fetchImpl: mockFetch,
  });
  assert.equal(picked2.ok, true);
  assert.equal(picked2.source, "nominatim");
  assert.equal(picked2.lat, 35.658);
  assert.equal(picked2.countryCode, "JP");

  const outOfRange = await geocodeMod.resolveLocationTarget("Tokyo Tower", {
    pick: 5,
    fetchImpl: mockFetch,
  });
  assert.equal(outOfRange.ok, false);
  assert.equal(outOfRange.code, "PICK_OUT_OF_RANGE");

  const empty = await geocodeMod.resolveLocationTarget("NowhereXYZ", {
    fetchImpl: async () => ({ ok: true, json: async () => [] }),
  });
  assert.equal(empty.ok, false);
  assert.equal(empty.code, "LOCATION_NOT_FOUND");
});

// ---------------------------------------------------------------------------
// motionphoto.mjs — ISOBMFF layout validation, Samsung SEFT, XMP builder
// ---------------------------------------------------------------------------

function makeBox(type, payload) {
  const buf = Buffer.alloc(8 + payload.length);
  buf.writeUInt32BE(buf.length, 0);
  buf.write(type, 4, 4, "ascii");
  payload.copy(buf, 8);
  return buf;
}

test("motionphoto: validateMotionPhotoLayout accepts trailing mpvd and rejects mpvd-before-mdat", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gphotos-mp-test-"));
  try {
    const ftyp = makeBox("ftyp", Buffer.from("heic\x00\x00\x00\x00heic"));
    const meta = makeBox("meta", Buffer.alloc(16));
    const mdat = makeBox("mdat", Buffer.from("image-bytes"));
    const fakeVideo = Buffer.from("fake-mov-stream");
    const { trailer: mpvd } = motionMod.buildSamsungTagsBuffer(
      fakeVideo,
      "heic",
      ftyp.length + meta.length + mdat.length
    );

    const goodPath = path.join(tmpDir, "good.heic");
    fs.writeFileSync(goodPath, Buffer.concat([ftyp, meta, mdat, mpvd]));
    const goodCheck = motionMod.validateMotionPhotoLayout(goodPath, "heic");
    assert.equal(goodCheck.ok, true);
    assert.deepEqual(
      goodCheck.boxes,
      ["ftyp", "meta", "mdat", "mpvd"]
    );

    const badPath = path.join(tmpDir, "bad.heic");
    // Reproduces the #2/#3 exiftool corruption: mpvd sits before mdat
    fs.writeFileSync(badPath, Buffer.concat([ftyp, meta, mpvd, mdat]));
    const badCheck = motionMod.validateMotionPhotoLayout(badPath, "heic");
    assert.equal(badCheck.ok, false);
    assert.match(badCheck.error, /must end with \[mdat, mpvd\]/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("motionphoto: buildMotionPhotoXmp preserves existing tags and injects Container:Directory", () => {
  const existing = `<x:xmpmeta xmlns:x="adobe:ns:meta/">
 <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
  <rdf:Description rdf:about=""
    xmlns:HDRGainMap="http://ns.apple.com/HDRGainMap/1.0/"
    xmlns:exif="http://ns.adobe.com/exif/1.0/"
    exif:DateTimeOriginal="2026-10-01T12:34:00+08:00">
   <HDRGainMap:HDRGainMapVersion>65536</HDRGainMap:HDRGainMapVersion>
  </rdf:Description>
 </rdf:RDF>
</x:xmpmeta>`;

  const xmp = motionMod.buildMotionPhotoXmp(existing, {
    primaryMime: "image/heic",
    videoMime: "video/quicktime",
    padding: 8,
    motionLength: 2923425,
    timestampUs: 1500000,
  });

  assert.match(xmp, /GCamera:MotionPhoto="1"/);
  assert.match(xmp, /GCamera:MotionPhotoVersion="1"/);
  assert.match(xmp, /GCamera:MotionPhotoPresentationTimestampUs="1500000"/);
  assert.match(xmp, /Item:Mime="image\/heic"/);
  assert.match(xmp, /Item:Padding="8"/);
  assert.match(xmp, /Item:Mime="video\/quicktime"/);
  assert.match(xmp, /Item:Length="2923425"/);
  assert.match(xmp, /exif:DateTimeOriginal="2026-10-01T12:34:00\+08:00"/);
  assert.match(xmp, /<HDRGainMap:HDRGainMapVersion>65536<\/HDRGainMap:HDRGainMapVersion>/);
});

test("motionphoto: detectEmbeddedMotionPhoto and unpackMotionPhoto extract primary + video cleanly", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gphotos-unpack-"));
  try {
    const ftyp = makeBox("ftyp", Buffer.from("heic\x00\x00\x00\x00heic"));
    const meta = makeBox("meta", Buffer.alloc(16));
    const mdat = makeBox("mdat", Buffer.from("primary-heic-payload"));
    const primaryBuf = Buffer.concat([ftyp, meta, mdat]);
    const movBox = makeBox("ftyp", Buffer.from("qt  \x00\x00\x00\x00qt  "));
    const movMoov = makeBox("moov", Buffer.from("video-atoms"));
    const fakeMov = Buffer.concat([movBox, movMoov]);
    const { trailer: mpvd } = motionMod.buildSamsungTagsBuffer(fakeMov, "heic", primaryBuf.length);

    const muxedPath = path.join(tmpDir, "IMG_4523_mp.heic");
    fs.writeFileSync(muxedPath, Buffer.concat([primaryBuf, mpvd]));

    const detected = motionMod.detectEmbeddedMotionPhoto(muxedPath);
    assert.equal(detected.isMotionPhoto, true);
    assert.equal(detected.format, "heic");

    const unpacked = motionMod.unpackMotionPhoto(muxedPath, path.join(tmpDir, "out"));
    assert.ok(unpacked);
    assert.deepEqual(fs.readFileSync(unpacked.primaryPath), primaryBuf);
    assert.deepEqual(fs.readFileSync(unpacked.videoPath), fakeMov);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
