// A stand-in Audiveris for the test suite: same CLI surface (-batch -export -sheets
// -output), behavior keyed off the INPUT FILENAME so each corpus-taught scenario is
// reproducible without Java. CI never needs the real engine.
import { mkdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { crc32 } from 'node:zlib';

const processArguments = process.argv.slice(2);
// Echo the JVM-options env var the service sets for heap sizing, so the suite can
// assert it actually reaches the spawned engine (the real start script reads it).
if (process.env.AUDIVERIS_OPTS) {
  console.log(`[fake] AUDIVERIS_OPTS=${process.env.AUDIVERIS_OPTS}`);
}
const outputIndex = processArguments.indexOf('-output');
const outputDirectory = outputIndex >= 0 ? processArguments[outputIndex + 1] : '.';
// One argv entry per sheet number, like the real service sends (int[] handler form).
const sheetsIndex = processArguments.indexOf('-sheets');
let sheets = null;
if (sheetsIndex >= 0) {
  sheets = [];
  for (let index = sheetsIndex + 1; index < processArguments.length; index++) {
    if (!/^\d+$/.test(processArguments[index])) break;
    sheets.push(processArguments[index]);
  }
}
const inputPath = processArguments[processArguments.length - 1];
// Echo the resolution the service asked for, so the suite can assert the large-page retry.
const resolutionArgument = processArguments.find((argument) => argument.includes('pdfResolution='));
const pdfResolution = resolutionArgument ? Number(resolutionArgument.split('=')[1]) : 300;
console.log(`[fake] pdfResolution=${pdfResolution}`);
// The real engine's refusal of a page over its 20-megapixel limit: it logs the image it
// loaded, then refuses it. Abode (12.6 x 16.6 in, 909.4488 x 1196.623 pt) is 5052x6647 =
// 33,580,644 pixels at 400 DPI and fits from 308 DPI down.
const refuseLargePage = (widthPixels, heightPixels, { logLoadedSize = true } = {}) => {
  const pixelCount = (widthPixels * heightPixels).toLocaleString('en-US');
  if (logLoadedSize) {
    console.log(`INFO  [large#1]  SheetStub 1278 | Loaded image #1 ${widthPixels}x${heightPixels} from /work/in/input.pdf`);
  }
  console.log(`WARN  [large#1]  SheetStub 411  | Too large image: ${pixelCount} pixels (vs 20,000,000 max)`);
  console.log('INFO  [large#1]  SheetStub 1194 | Sheet large#1 flagged as invalid.');
  console.log('INFO  [large]  Book 596  | Could not export since transcription did not complete successfully');
};
const scenario = basename(inputPath).replace(/\.pdf$/i, '');
// The job store always uploads as input.pdf — the scenario travels in the CONTENT when
// the filename is generic (the store writes the original name as the first line).
import { readFileSync } from 'node:fs';
const contentScenario = (() => {
  try {
    return readFileSync(inputPath, 'utf8').split('\n')[0].trim();
  } catch {
    return '';
  }
})();
// A first line of `scenario:<name>` names the scenario whatever the file is called, so a test
// can upload a file with spaces or non-Latin letters in its name.
const namedInContent = (() => {
  try {
    return readFileSync(inputPath, 'latin1')
      .split(/\r?\n/)
      .find((line) => line.startsWith('scenario:'));
  } catch {
    return undefined;
  }
})();
const effectiveScenario = namedInContent
  ? namedInContent.slice('scenario:'.length).trim()
  : scenario === 'input'
    ? contentScenario
    : scenario;

// The real engine logs one ScoreExporter line per score it writes, even when two scores are
// written to the same path.
const writeMovement = (
  bookName,
  movementFilename,
  content = `<fake-mxl scenario="${effectiveScenario}"/>`,
  { quietLog = false } = {},
) => {
  const bookDirectory = join(outputDirectory, bookName);
  mkdirSync(bookDirectory, { recursive: true });
  const path = join(bookDirectory, movementFilename);
  writeFileSync(path, content);
  if (quietLog) return;
  console.log(
    `INFO  [${bookName}]  ScoreExporter 164  | Score ${movementFilename.replace(/\.mxl$/, '')} exported to ${path}`,
  );
};

/**
 * Audiveris 5.10/5.11's grouping and naming of a book's scores (Book.createScores,
 * Book.getScoreExportPaths, CLI's temporary score list). A score breaks at a sheet that was
 * not selected and at a movement start; a sheet with a mid-page movement start holds the end
 * of one score and the start of the next. A full run names its scores `.mvt1`, `.mvt2`, …;
 * under `-sheets` the scores sit in a temporary list the book does not know, so every id is
 * null and every score of a multi-score export is written to the SAME `.mvtnull.mxl` — the
 * later one overwriting the earlier (Heaven Meko' Bi C, 2026-12-27). Each score's export is
 * logged as the real 5.10.2 run.log does: the sheets it holds, then the file it went to.
 * `quietLog` drops both lines, for an engine whose log the service cannot read.
 */
const exportBook = (
  bookName,
  { totalSheets, brokenSheets = [], movementStarts = [], midPageStarts = [], quietLog = false },
) => {
  console.log(`Book ${bookName} has ${totalSheets} sheets`);
  const selected = sheets ? sheets.map(Number) : Array.from({ length: totalSheets }, (_, index) => index + 1);
  const broken = selected.filter((sheet) => brokenSheets.includes(sheet));
  if (broken.length > 0) {
    for (const sheet of broken) console.log(`Sheet ${bookName}#${sheet} flagged as invalid.`);
    console.log('Could not export since transcription did not complete successfully');
    return;
  }
  const scores = [];
  let previousSheet = null;
  for (const sheet of selected) {
    const startsScore = previousSheet === null || sheet !== previousSheet + 1 || movementStarts.includes(sheet);
    if (startsScore) scores.push([]);
    scores[scores.length - 1].push(sheet);
    if (midPageStarts.includes(sheet)) scores.push([sheet]);
    previousSheet = sheet;
  }
  scores.forEach((scoreSheets, index) => {
    const movementId = sheets ? 'null' : String(index + 1);
    const scoreName = scores.length > 1 ? `${bookName}.mvt${movementId}` : bookName;
    if (!quietLog) {
      const sheetTags = scoreSheets.map((sheet) => `#${sheet}`).join('');
      console.log(`INFO  [${bookName}]  PartwiseBuilder 2706 | Exporting sheet(s): [${sheetTags}]`);
    }
    writeMovement(bookName, `${scoreName}.mxl`, `<fake-mxl sheets="${scoreSheets.join(' ')}"/>`, { quietLog });
  });
};

/** A real .mxl the way the engine writes one: a zip whose score carries the input's absolute
 *  path in <source> and in the source-file field, stamped with the time of the run. */
const writeSourcedMovement = () => {
  const files = [
    ['META-INF/container.xml', '<container><rootfiles><rootfile full-path="book.xml"/></rootfiles></container>'],
    [
      'book.xml',
      `<score-partwise><identification><encoding><encoding-date>${process.hrtime.bigint()}</encoding-date></encoding>` +
        `<source>${inputPath}</source><miscellaneous><miscellaneous-field name="source-file">${inputPath}</miscellaneous-field></miscellaneous></identification></score-partwise>`,
    ],
  ];
  const now = new Date();
  const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const dosDate = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const [name, text] of files) {
    const nameBytes = Buffer.from(name);
    const data = Buffer.from(text);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(dosTime, 10);
    header.writeUInt16LE(dosDate, 12);
    header.writeUInt32LE(crc32(data), 14);
    header.writeUInt32LE(data.length, 18);
    header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    header.copy(central, 6, 4, 30);
    central.writeUInt32LE(offset, 42);
    localParts.push(header, nameBytes, data);
    centralParts.push(central, nameBytes);
    offset += 30 + nameBytes.length + data.length;
  }
  const centralDirectory = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralDirectory.length, 12);
  end.writeUInt32LE(offset, 16);
  const bookDirectory = join(outputDirectory, 'book');
  mkdirSync(bookDirectory, { recursive: true });
  writeFileSync(join(bookDirectory, 'book.mxl'), Buffer.concat([...localParts, centralDirectory, end]));
};

switch (effectiveScenario) {
  case 'sourced':
    console.log('Processing book book, 1 sheets');
    writeSourcedMovement();
    break;
  case 'ok':
    console.log('Processing book ok, 1 sheets');
    writeMovement('ok', 'ok.mxl');
    break;
  case 'movements':
    console.log('Processing book movements, 6 sheets');
    writeMovement('movements', 'movements.mvt1.mxl');
    writeMovement('movements', 'movements.mvt2.mxl');
    break;
  case 'rhythms':
    console.log('Voice excess 1/8 at measure 12 — no correct rhythm could be found');
    break;
  case 'rhythms-noisy':
    // A real 5.10.2 run logs exception NAMES as WARN noise and carries on (the
    // Love-is-a-Verb tuning log): the rhythm abort underneath must still win.
    console.log('WARN [book] PartwiseBuilder.java:3244 | Error visiting System#2 in {Page#1.2}');
    console.log(
      'java.lang.NullPointerException: Cannot invoke "org.audiveris.omr.sheet.Part.getFirstMeasure()" because "refPart" is null',
    );
    console.log('\tat org.audiveris.omr.sheet.Part.createDummyPart(Part.java:359)');
    console.log('Voice excess 1/8 at measure 12 — no correct rhythm could be found');
    break;
  case 'rhythms-then-fatal':
    // A rhythm abort followed by a fatal-looking line: the specific class still wins over
    // the crash branch, which must stay LAST.
    console.log('Could not load the rest');
    console.log('Voice excess 1/8 at measure 12 — no correct rhythm could be found');
    console.log('Exception in thread "main" java.lang.IllegalStateException: after the abort');
    break;
  case 'unreadable-then-fatal':
    console.log('Could not load input as a score');
    console.log('Exception in thread "main" java.lang.IllegalStateException: after the refusal');
    break;
  case 'warn-noise-only':
    // WARN-level exception names, no rhythm text, no output: not a crash — "produced no
    // output" is the honest answer, and a bare exception name must not become one.
    console.log('WARN [book] PartwiseBuilder.java:3244 | Error visiting System#2 in {Page#1.2}');
    console.log('java.lang.NullPointerException: Cannot invoke "Part.getFirstMeasure()"');
    break;
  case 'rhythms-then-oom':
    // Rhythm noise and then the heap dies: "fewer pages may work" is the useful answer,
    // not "a retry cannot help" — heap exhaustion outranks the rhythm class.
    console.log('Voice excess 1/8 at measure 12 — no correct rhythm could be found');
    console.log('Exception in thread "main" java.lang.OutOfMemoryError: Java heap space');
    break;
  case 'oom':
    console.log('Exception in thread "main" java.lang.OutOfMemoryError: Java heap space');
    break;
  case 'crash':
    console.log('Exception in thread "main" java.lang.IllegalStateException: boom');
    console.log('\tat org.audiveris.omr.Main.main(Main.java:263)');
    break;
  case 'badsheet':
    console.log('Book badsheet has 3 sheets');
    if (sheets && !sheets.includes('2')) {
      writeMovement('badsheet', 'badsheet.mxl');
    } else {
      console.log('Sheet #2 flagged invalid — export aborted');
    }
    break;
  case 'gap-book':
    // Heaven Meko' Bi C in small: a broken page in the middle of an otherwise clean book.
    exportBook('gap-book', { totalSheets: 5, brokenSheets: [3] });
    break;
  case 'split-run':
    // The healthy pages after a broken first page hold a movement start of their own.
    exportBook('split-run', { totalSheets: 4, brokenSheets: [1], movementStarts: [3] });
    break;
  case 'mid-page-split':
    // A new movement starts halfway down page 3: no choice of pages keeps both halves.
    exportBook('mid-page-split', { totalSheets: 4, brokenSheets: [1], midPageStarts: [3] });
    break;
  case 'gap-then-hang':
    // Two broken pages leave three runs; the middle one uses its whole budget, so the last
    // must not start.
    if (sheets && sheets[0] === '3') await new Promise((resolve) => setTimeout(resolve, 5000));
    exportBook('gap-then-hang', { totalSheets: 6, brokenSheets: [2, 4] });
    break;
  case 'split-run-quiet-log':
    // split-run on an engine whose log names no export: the `.mvtnull.` file alone shows the loss.
    exportBook('split-run-quiet-log', { totalSheets: 4, brokenSheets: [1], movementStarts: [3], quietLog: true });
    break;
  case 'split-run-then-more':
    // A run that splits, followed by another run: the redo must keep its place in page order.
    exportBook('split-run-then-more', { totalSheets: 6, brokenSheets: [1, 5], movementStarts: [3] });
    break;
  case 'split-run-then-hang':
    // The run splits and then uses its whole budget: the file it wrote is all there is.
    exportBook('split-run-then-hang', { totalSheets: 4, brokenSheets: [1], movementStarts: [3] });
    if (sheets && sheets.length > 1) await new Promise((resolve) => setTimeout(resolve, 5000));
    break;
  case 'slow-salvage':
    // Every pass takes 2 s: a job limit shared by all passes runs out on the second run.
    await new Promise((resolve) => setTimeout(resolve, 2000));
    exportBook('slow-salvage', { totalSheets: 5, brokenSheets: [2, 4] });
    break;
  case 'slow':
    await new Promise((resolve) => setTimeout(resolve, 5000));
    break;
  case 'slowtree': {
    // A launcher that hands the real work to a child (the jpackage .exe over its JVM):
    // the grandchild sleeps long, writes its pid next to the input so the suite can
    // check the timeout kill reached it, and the "launcher" waits for it.
    const { spawn } = await import('node:child_process');
    const { writeFileSync: writePid } = await import('node:fs');
    const grandchild = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], {
      stdio: 'ignore',
    });
    writePid(`${inputPath}.grandchild-pid`, String(grandchild.pid));
    await new Promise((resolve) => grandchild.on('exit', resolve));
    break;
  }
  case 'large-pages':
    if (pdfResolution > 308) refuseLargePage(5052, 6647);
    else writeMovement(effectiveScenario, `${effectiveScenario}.mxl`);
    break;
  case 'large-pages-no-size':
    // A refusal with no `Loaded image` line: the count alone sets the resolution.
    if (pdfResolution > 308) refuseLargePage(5052, 6647, { logLoadedSize: false });
    else writeMovement(effectiveScenario, `${effectiveScenario}.mxl`);
    break;
  case 'poster':
    // 24 x 36 in: 9600x14400 at 400 DPI, 155 megapixels — over the limit even at 300 DPI.
    refuseLargePage(9600, 14400);
    break;
  case 'large-pages-then-hang':
    // A refusal logged early, then the run uses its whole budget: no refit may follow.
    refuseLargePage(5052, 6647);
    await new Promise((resolve) => setTimeout(resolve, 5000));
    break;
  case 'too-large-image.png':
    console.log('WARN  [image#1]  SheetStub 411  | Too large image: 30,000,000 pixels (vs 20,000,000 max)');
    console.log('INFO  [image#1]  SheetStub 1194 | Sheet image#1 flagged as invalid.');
    break;
  case 'garbage':
    console.log('Could not load input as a score');
    break;
  default:
    console.log(`Unknown fake scenario "${effectiveScenario}"`);
}
