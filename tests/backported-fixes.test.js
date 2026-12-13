// Fixes brought over from the GP-200 & GP-50 Patch Manager (2026-12-12),
// each found on a real GP-200 there (its journal, 2026-12-07 to 2026-12-12):
//   1. Valeton's PARM header at 0x28 in every file saved (without it,
//      Valeton's editor can't import the file);
//   2. a Style past Valeton's 20-entry list written as 0, and said (such a
//      value crashes Valeton's GP-200 software);
//   3. a write cut by unplugging stops at once and says what was verified;
//   4. the pedal counts as connected only once it answers;
//   5. Template says what to do with a zip.
// The fake pedal's dumps start with a real dump's 6 bytes (fake-pedal.js
// PEDAL_DUMP_HEAD): fakes cut from .prst files hid fix 1.

import assert from "node:assert/strict";
import { test } from "node:test";
import { CLOSED, connectAnswering, GP200 } from "../src/core/device.js";
import { readSlots } from "../src/core/export.js";
import { Logger } from "../src/core/log.js";
import {
  buildPrstFromDump, CHECKSUM_OFF, diffPrstContent, exportPrst, hasParmHeader, PARM_HEADER, PARM_HEADER_OFF, prstChecksum,
} from "../src/core/prst.js";
import { writeResultText } from "../src/core/screens.js";
import { skeletonBytes } from "../src/core/skeleton.js";
import { slotToDisplayLabel } from "../src/core/slots.js";
import { buildUploadImage } from "../src/core/sysex.js";
import { planTemplate, templateWarnings, ZIP_MESSAGE } from "../src/core/template.js";
import { planUpload, planWarnings, writeSlots } from "../src/core/upload.js";
import { createZip } from "../src/core/zip.js";
import { baseDump, dumpWithName } from "./helpers/fixtures.js";
import { FakePedal } from "./helpers/fake-pedal.js";

const VALETON = [0x4d, 0x52, 0x41, 0x50, 0x94, 0x04]; // "MRAP" 94 04, from Valeton's own exports
const OLD_HEAD = [0, 0, 4, 0, 1, 0]; // what our files had at 0x28 before the fix
const checksumOk = (f) => ((f[CHECKSUM_OFF] << 8) | f[CHECKSUM_OFF + 1]) === prstChecksum(f);
const NO_DELAY = { chunkGapMs: 0, settleMs: 0, presetChangeMs: 0 };
const prstNamed = (name) => exportPrst(dumpWithName(name), skeletonBytes());

function setup(pedalOpts = {}, deviceOpts = {}) {
  const fake = new FakePedal({ defaultDump: baseDump(), ...pedalOpts });
  const log = new Logger();
  const dev = new GP200({ input: fake.input, output: fake.output, log, timing: NO_DELAY, ...deviceOpts });
  return { fake, log, dev };
}

// ---- 1. PARM header -----------------------------------------------------------

test("PARM header: Valeton's bytes, at 0x28", () => {
  assert.equal(PARM_HEADER_OFF, 0x28);
  assert.deepEqual([...PARM_HEADER], VALETON);
});

test("PARM header: a backup of a real-looking dump carries it, with a right checksum (export and raw)", () => {
  const dump = baseDump();
  assert.deepEqual([...dump.subarray(0, 6)], OLD_HEAD, "the test dump starts as a real one");
  for (const [kind, f] of [["export", exportPrst(dump, skeletonBytes())], ["raw", buildPrstFromDump(dump, skeletonBytes())]]) {
    assert.deepEqual([...f.subarray(0x28, 0x2e)], VALETON, kind);
    assert.ok(hasParmHeader(f), kind);
    assert.ok(checksumOk(f), `${kind} checksum`);
  }
});

test("PARM header: the rest of the dump is still laid out from 0x2E", () => {
  const dump = baseDump();
  dump[6] = 0x77; // first dump byte after the pedal's 6 (file 0x2E)
  dump[0x44 - 0x28] = 0x41; // name[0]
  const f = buildPrstFromDump(dump, skeletonBytes());
  assert.equal(f[0x2e], 0x77);
  assert.equal(f[0x44], 0x41);
});

test("PARM header: a backup read from the fake pedal has it", async () => {
  const { dev, log } = setup();
  await dev.connect();
  const { entries } = await readSlots(dev, [0, 1], { skeleton: skeletonBytes(), log });
  assert.equal(entries.length, 2);
  for (const e of entries) assert.deepEqual([...e.data.subarray(0x28, 0x2e)], VALETON, e.label);
});

test("PARM header: files with and without it upload exactly the same", () => {
  const withIt = exportPrst(baseDump(), skeletonBytes());
  const without = Uint8Array.from(withIt);
  without.set(OLD_HEAD, 0x28);
  assert.equal(hasParmHeader(without), false);
  assert.deepEqual(buildUploadImage(withIt, 133), buildUploadImage(without, 133));
});

test("PARM header: an older backup without it restores, is logged, and backs up with it", async () => {
  const { log, dev } = setup({ dumps: new Map([[0, dumpWithName("Old")]]) });
  log.debugEnabled = true;
  await dev.connect();
  const skeleton = skeletonBytes();
  const fresh = (await readSlots(dev, [0], { skeleton, log })).entries[0];
  const old = Uint8Array.from(fresh.data);
  old.set(OLD_HEAD, 0x28);
  const w = await writeSlots(dev, planUpload([{ name: "00A_Old.prst", data: old }], 252).items, { skeleton, log, betweenSlotsMs: 0 });
  assert.equal(w.failed.length, 0);
  assert.ok(log.lines.some((l) => l.includes("1 file(s) without Valeton's PARM header at 0x28 (64A)")), "logged");
  const after = (await readSlots(dev, [252], { skeleton, log })).entries[0].data;
  assert.deepEqual([...after.subarray(0x28, 0x2e)], VALETON, "a new backup of it has the header");
  assert.deepEqual(diffPrstContent(fresh.data, after), []);
});

// ---- 2. Style past Valeton's list ------------------------------------------

const withStyle = (n) => { const d = prstNamed("Styled"); d[0x3c] = n; d.set(new Uint8Array(2), CHECKSUM_OFF); return d; };

test("Restore: a Style of 20 is written as 0 and said; 19 is kept; the file itself untouched", () => {
  const bad = withStyle(20);
  const edge = withStyle(19);
  const plan = planUpload([{ name: "a.prst", data: bad }, { name: "b.prst", data: edge }], 0);
  const [a, b] = plan.items;
  assert.equal(a.data[0x3c], 0, "Style 20 written as 0");
  assert.equal(a.styleReset, 20);
  assert.ok(checksumOk(a.data), "checksum recomputed");
  assert.deepEqual([...a.data.keys()].filter((i) => a.data[i] !== bad[i] && i < CHECKSUM_OFF), [0x3c], "nothing else changed");
  assert.equal(bad[0x3c], 20, "the user's file isn't changed");
  assert.equal(b.data, edge, "Style 19 (07 User8) is written as it is");
  assert.deepEqual(planWarnings(plan), ["1A: Style 20 isn't in Valeton's list (it crashes Valeton's editor); written as none."]);
});

test("Restore: the pedal gets Style 0 for a Style-20 file", async () => {
  const { log, dev, fake } = setup();
  await dev.connect();
  const items = planUpload([{ name: "a.prst", data: withStyle(25) }], 252).items;
  const w = await writeSlots(dev, items, { skeleton: skeletonBytes(), log, betweenSlotsMs: 0 });
  assert.equal(w.failed.length, 0);
  assert.equal(fake.dumps.get(252)[0x3c - 0x28], 0);
});

test("Template: every slot gets Style 0, said once; a good Style says nothing", () => {
  const range = [252, 253, 254];
  const plan = planTemplate({ name: "t.prst", data: withStyle(20) }, range, () => "It's GP-200", "all");
  assert.ok(plan.items.length === 3 && plan.items.every((i) => i.data[0x3c] === 0));
  assert.deepEqual(templateWarnings(plan).filter((x) => /Style/.test(x)),
    ["Style 20 isn't in Valeton's list (it crashes Valeton's editor); written as none."]);
  const ok = planTemplate({ name: "t.prst", data: withStyle(19) }, range, () => "It's GP-200", "all");
  assert.equal(ok.styleReset, null);
  assert.ok(!templateWarnings(ok).some((x) => /Style/.test(x)));
});

// ---- 3. A write cut by unplugging -----------------------------------------------

/** Unplug the fake when `when(msg)` first holds: nothing reaches it after,
 *  and a moment later the app's port event closes the connection. */
function unplugOn(fake, dev, when) {
  const w = { afterClose: 0, gone: false };
  const send = fake.output.send.bind(fake.output);
  fake.output.send = (data) => {
    if (dev.closed) w.afterClose++;
    if (!w.gone && when(data)) {
      w.gone = true;
      setImmediate(() => dev.close());
    }
    if (!w.gone) send(data);
  };
  return w;
}

const MINUTE = 60_000;
const isReadBack = (d) => d[8] === 0x11 && d[9] === 0x10;
const NAMES = ["One", "Two", "Three", "Four", "Five"];

for (const [pacing, timing] of [
  ["fast", { ...NO_DELAY, readBackTimeoutMs: MINUTE, readBackRetryMs: 25, readBackLimitMs: MINUTE }],
  ["the CLI's", { chunkGapMs: 0, settleMs: 20, presetChangeMs: 5 }],
]) {
  test(`unplugged in the third patch (${pacing} pacing): stops there at once, says what was verified`, { timeout: 5000 }, async () => {
    const { fake, log, dev } = setup({}, { timeoutMs: MINUTE, timing });
    await dev.connect();
    const items = planUpload(NAMES.map((n, i) => ({ name: `0${i}_${n}.prst`, data: prstNamed(n) })), 240).items;
    let writes = 0;
    const w = unplugOn(fake, dev, (d) => isReadBack(d) && ++writes === 3);
    const out = await writeSlots(dev, items, { skeleton: skeletonBytes(), log, betweenSlotsMs: 0 });
    assert.deepEqual(out.results.map((r) => r.label), ["61A", "61B"], "two verified");
    assert.deepEqual(out.failed, []);
    assert.equal(out.unconfirmed?.label, "61C");
    assert.equal(out.stopped, CLOSED);
    assert.equal(w.afterClose, 0, "nothing more sent to the unplugged pedal");
    assert.equal(fake.writes.size, 3, "patches 4 and 5 never sent");
    const r = writeResultText({ job: "restore", out, total: 5, labelOf: slotToDisplayLabel, doneText: "Restored 5 patches", secs: "1.0" });
    assert.deepEqual(r, { kind: "failed", text: "Stopped after 2 of 5, all verified: the connection was closed. 61-C wasn't confirmed; the rest were not written." });
  });
}

test("a closed connection fails a request at once, not by its timeout", { timeout: 5000 }, async () => {
  const { dev } = setup({ faults: () => [] }, { timeoutMs: MINUTE });
  await dev.connect();
  const reading = dev.readDump(0);
  setImmediate(() => dev.close());
  await assert.rejects(reading, new RegExp(CLOSED));
  await assert.rejects(dev.readDump(1), new RegExp(CLOSED), "and every later one");
});

test("write result texts: all verified, Stop pressed, a failure with a cut", () => {
  const ok = (slot) => ({ slot, ok: true });
  const lab = slotToDisplayLabel;
  assert.deepEqual(writeResultText({ job: "restore", out: { results: [ok(0), ok(1)], failed: [], cancelled: false, stopped: null, unconfirmed: null }, total: 2, labelOf: lab, doneText: "Restored 2 patches", secs: "0.3" }),
    { kind: "done", text: "Restored 2 patches, all verified, in 0.3 s." });
  assert.equal(writeResultText({ job: "restore", out: { results: [ok(0)], failed: [], cancelled: true, stopped: null, unconfirmed: null }, total: 3, labelOf: lab }).text,
    "Stopped after 1 of 3, all verified; the rest were not written.");
  const bad = { slot: 1, ok: false };
  assert.equal(writeResultText({ job: "template", out: { results: [ok(0), bad], failed: [bad], cancelled: false, stopped: CLOSED, unconfirmed: { slot: 2 } }, total: 5, labelOf: lab }).text,
    "Wrote 2 of 5: 1 verified, 1 NOT verified (1-B; marked in red, see Help). Stopped early: the connection was closed. 1-C wasn't confirmed; the rest were not written.");
  assert.equal(writeResultText({ job: "restore", out: { results: [], failed: [], cancelled: false, stopped: CLOSED, unconfirmed: { slot: 0 } }, total: 1, labelOf: lab }).text,
    "Stopped: the connection was closed. 1-A wasn't confirmed.");
});

// ---- 4. Connected only once it answers ---------------------------------------

test("connect: an identity reply, or else a read of 1-A; a pedal that answers neither fails", async () => {
  const answering = setup();
  await connectAnswering(answering.dev);
  const quiet = setup({ answerIdentity: false });
  await connectAnswering(quiet.dev);
  assert.ok(quiet.log.lines.some((l) => l.includes("The GP-200 answered a read of 1-A")));
  const gone = setup({ answerIdentity: false, faults: () => [] }, { timeoutMs: 20, attempts: 1 });
  await assert.rejects(connectAnswering(gone.dev), /The GP-200 didn't answer/);
});

// ---- 5. Template and a zip ----------------------------------------------------

test("Template given a zip says to unzip it; another bad file keeps its message", () => {
  const zip = createZip([{ name: "01A_x.prst", data: prstNamed("x") }]);
  assert.throws(() => planTemplate({ name: "one.zip", data: zip }, [0], () => null), { message: ZIP_MESSAGE });
  assert.equal(ZIP_MESSAGE, "That's a zip. Template needs one .prst file; unzip it and choose one.");
  assert.throws(() => planTemplate({ name: "x.txt", data: new Uint8Array(10) }, [0], () => null), /x.txt is not a valid .prst file/);
});
