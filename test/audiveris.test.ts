import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  brokenSheetsOf,
  contiguousRunsOf,
  convertScore,
  exportedScoreCountOf,
  exportedScoreSheetsOf,
  redoRunsOf,
  salvagedMovementNameOf,
  totalSheetsOf,
  validateJavaMaxHeap,
  type OmrResult,
  type OmrRunOptions,
} from '../src/audiveris';

const FAKE: readonly string[] = ['node', join(process.cwd(), 'fake-audiveris', 'fake.mjs')];
const options = (timeoutMs = 30_000): OmrRunOptions => ({ audiverisCommand: FAKE, timeoutMs });

const temporaryDirectories: string[] = [];
async function scenarioInput(scenario: string): Promise<{ inputPath: string; outDirectory: string }> {
  const directory = await mkdtemp(join(tmpdir(), 'omr-test-'));
  temporaryDirectories.push(directory);
  const inputPath = join(directory, `${scenario}.pdf`);
  await writeFile(inputPath, `${scenario}\n(fake score)`);
  return { inputPath, outDirectory: join(directory, 'out') };
}
afterEach(async () => {
  for (const directory of temporaryDirectories.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

describe('convertScore — the corpus-taught contract', () => {
  it('a clean book exports one movement', async () => {
    const { inputPath, outDirectory } = await scenarioInput('ok');
    const result = await convertScore(inputPath, outDirectory, options());
    expect(result.status).toBe('done');
    expect(result.movements.map((movement) => movement.filename)).toEqual(['ok/ok.mxl']);
    expect(result.excludedSheets).toBeUndefined();
  });

  it('a movement-split book returns EVERY movement, name-sorted (never just the first)', async () => {
    const { inputPath, outDirectory } = await scenarioInput('movements');
    const result = await convertScore(inputPath, outDirectory, options());
    expect(result.status).toBe('done');
    expect(result.movements.map((movement) => movement.filename)).toEqual([
      'movements/movements.mvt1.mxl',
      'movements/movements.mvt2.mxl',
    ]);
  });

  it('a broken sheet triggers a salvage retry per run of healthy pages — the rest of the book survives', async () => {
    const { inputPath, outDirectory } = await scenarioInput('badsheet');
    const result = await convertScore(inputPath, outDirectory, options());
    expect(result.status).toBe('done');
    expect(result.movements.map((movement) => movement.filename)).toEqual([
      'sheet-1/badsheet/badsheet.mvt1.mxl',
      'sheet-3/badsheet/badsheet.mvt2.mxl',
    ]);
    expect(result.excludedSheets).toEqual([2]); // the client must tell its user pages are missing
  });

  it('a rhythm-analysis abort is named explicitly — no retry can help', async () => {
    const { inputPath, outDirectory } = await scenarioInput('rhythms');
    const result = await convertScore(inputPath, outDirectory, options());
    expect(result.status).toBe('failed');
    expect(result.failure?.class).toBe('rhythm-analysis-abort');
    expect(result.logTail).toContain('no correct rhythm');
  });

  it('a rhythm abort still classifies as one when the log also carries WARN-level exception names', async () => {
    const { inputPath, outDirectory } = await scenarioInput('rhythms-noisy');
    const result = await convertScore(inputPath, outDirectory, options());
    expect(result.status).toBe('failed');
    expect(result.failure?.class).toBe('rhythm-analysis-abort');
  });

  it('the crash branch stays LAST: a rhythm abort followed by a fatal line is still the rhythm abort', async () => {
    const { inputPath, outDirectory } = await scenarioInput('rhythms-then-fatal');
    const result = await convertScore(inputPath, outDirectory, options());
    expect(result.failure?.class).toBe('rhythm-analysis-abort');
  });

  it('… and an unreadable input followed by a fatal line is still the unreadable input', async () => {
    const { inputPath, outDirectory } = await scenarioInput('unreadable-then-fatal');
    const result = await convertScore(inputPath, outDirectory, options());
    expect(result.failure?.class).toBe('unreadable-input');
  });

  it('WARN-level exception names alone are not a crash — "produced no output" is the answer', async () => {
    const { inputPath, outDirectory } = await scenarioInput('warn-noise-only');
    const result = await convertScore(inputPath, outDirectory, options());
    expect(result.failure?.class).toBe('omr-failed');
    expect(result.failure?.detail).toContain('produced no output');
  });

  it('heap exhaustion outranks the rhythm class — rhythm noise and then an OOM is the OOM', async () => {
    const { inputPath, outDirectory } = await scenarioInput('rhythms-then-oom');
    const result = await convertScore(inputPath, outDirectory, options());
    expect(result.failure?.detail).toContain('out of memory');
  });

  it('heap exhaustion and a fatal crash are named, not left unclassified', async () => {
    const oom = await scenarioInput('oom');
    const oomResult = await convertScore(oom.inputPath, oom.outDirectory, options());
    expect(oomResult.failure?.class).toBe('omr-failed');
    expect(oomResult.failure?.detail).toContain('out of memory');
    const crash = await scenarioInput('crash');
    const crashResult = await convertScore(crash.inputPath, crash.outDirectory, options());
    expect(crashResult.failure?.detail).toContain('crashed');
  });

  it('an unreadable input is classified as such', async () => {
    const { inputPath, outDirectory } = await scenarioInput('garbage');
    const result = await convertScore(inputPath, outDirectory, options());
    expect(result.status).toBe('failed');
    expect(result.failure?.class).toBe('unreadable-input');
  });

  it('a hung run is killed and reported as a timeout', async () => {
    const { inputPath, outDirectory } = await scenarioInput('slow');
    const result = await convertScore(inputPath, outDirectory, options(500));
    expect(result.status).toBe('failed');
    expect(result.failure?.class).toBe('timeout');
  });

  it('the timeout kill reaches the engine’s CHILD too — a launcher over a JVM leaves nothing behind', async () => {
    // The wedged-pair incident: killing the shim left the JVM running past the budget.
    // On Windows this pin cannot bite: libuv puts every Node child in a job object with
    // kill-on-close, so a plain kill of the fake launcher already takes its grandchild
    // down — the real Audiveris.exe has no such job object. The POSIX run (CI is
    // ubuntu-latest) is the one that proves the process-group kill.
    const { inputPath, outDirectory } = await scenarioInput('slowtree');
    const result = await convertScore(inputPath, outDirectory, options(1500));
    expect(result.failure?.class).toBe('timeout');
    const { readFile } = await import('node:fs/promises');
    const grandchildPid = Number(await readFile(`${inputPath}.grandchild-pid`, 'utf8'));
    await new Promise((resolve) => setTimeout(resolve, 500));
    let alive = true;
    try {
      process.kill(grandchildPid, 0);
    } catch {
      alive = false;
    }
    expect(alive).toBe(false);
  });

  it('an abort (a deleted job) ends the run at once and says so', async () => {
    const { inputPath, outDirectory } = await scenarioInput('slow');
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 200);
    const startedAt = Date.now();
    const result = await convertScore(inputPath, outDirectory, options(30_000), controller.signal);
    expect(Date.now() - startedAt).toBeLessThan(4000);
    expect(result.status).toBe('failed');
    expect(result.failure?.detail).toContain('deleted');
  });
});

describe('salvage keeps every movement — the engine names every `-sheets` score alike', () => {
  const contentsOf = async (outDirectory: string, filenames: readonly string[]) =>
    Promise.all(filenames.map((filename) => readFile(join(outDirectory, filename), 'utf8')));
  const filenamesOf = (result: OmrResult) => result.movements.map((movement) => movement.filename);
  // Copied from the SolfaScribe app, packages/parsers/src/movements.ts movementNumberOf: the app
  // joins only the files whose names match, in this number's order, and keeps the first of any others.
  const APP_MOVEMENT_NUMBER = /\.mvt(\d+)\.(?:musicxml|xml|mxl)$/i;
  const appMovementNumbersOf = (filenames: readonly string[]) =>
    filenames.map((filename) => {
      const tag = APP_MOVEMENT_NUMBER.exec(filename);
      return tag ? Number(tag[1]) : null;
    });

  it('every salvaged file carries the app\'s `.mvtN.` tag, N counting up in page order across passes', async () => {
    for (const scenario of ['badsheet', 'gap-book', 'split-run', 'mid-page-split', 'split-run-then-more']) {
      const { inputPath, outDirectory } = await scenarioInput(scenario);
      const result = await convertScore(inputPath, outDirectory, options());
      const filenames = filenamesOf(result);
      expect(appMovementNumbersOf(filenames), scenario).toEqual(filenames.map((_, index) => index + 1));
    }
  });

  it('Heaven Meko\' Bi C in small: a broken middle page keeps BOTH sides, each its own pass, in page order', async () => {
    const { inputPath, outDirectory } = await scenarioInput('gap-book');
    const result = await convertScore(inputPath, outDirectory, options());
    expect(result.status).toBe('done');
    const filenames = filenamesOf(result);
    expect(filenames).toEqual(['sheets-1-2/gap-book/gap-book.mvt1.mxl', 'sheets-4-5/gap-book/gap-book.mvt2.mxl']);
    expect(await contentsOf(outDirectory, filenames)).toEqual([
      '<fake-mxl sheets="1 2"/>',
      '<fake-mxl sheets="4 5"/>',
    ]);
    expect(result.excludedSheets).toEqual([3]);
    expect(result.notes).toBeUndefined();
  });

  it('a run that still splits at a movement start is redone at its scores\' edges, as the log names them', async () => {
    const { inputPath, outDirectory } = await scenarioInput('split-run');
    const result = await convertScore(inputPath, outDirectory, options());
    expect(result.status).toBe('done');
    const filenames = filenamesOf(result);
    expect(filenames).toEqual(['sheet-2/split-run/split-run.mvt1.mxl', 'sheets-3-4/split-run/split-run.mvt2.mxl']);
    expect(await contentsOf(outDirectory, filenames)).toEqual(['<fake-mxl sheets="2"/>', '<fake-mxl sheets="3 4"/>']);
    expect(result.excludedSheets).toEqual([1]);
    expect(result.notes).toBeUndefined();
    // The colliding run's leftover file is gone, so nothing outside the manifest lingers.
    await expect(readFile(join(outDirectory, 'sheets-2-4/split-run/split-run.mvtnull.mxl'))).rejects.toThrow();
  });

  it('a log that names no export still redoes a run that left a `.mvtnull.` file, page by page', async () => {
    const { inputPath, outDirectory } = await scenarioInput('split-run-quiet-log');
    const result = await convertScore(inputPath, outDirectory, options());
    expect(result.status).toBe('done');
    const filenames = filenamesOf(result);
    expect(await contentsOf(outDirectory, filenames)).toEqual([
      '<fake-mxl sheets="2"/>',
      '<fake-mxl sheets="3"/>',
      '<fake-mxl sheets="4"/>',
    ]);
    expect(result.excludedSheets).toEqual([1]);
  });

  it('a redone run keeps its place in page order ahead of the runs after it', async () => {
    const { inputPath, outDirectory } = await scenarioInput('split-run-then-more');
    const result = await convertScore(inputPath, outDirectory, options());
    const filenames = filenamesOf(result);
    expect(filenames).toEqual([
      'sheet-2/split-run-then-more/split-run-then-more.mvt1.mxl',
      'sheets-3-4/split-run-then-more/split-run-then-more.mvt2.mxl',
      'sheet-6/split-run-then-more/split-run-then-more.mvt3.mxl',
    ]);
    expect(await contentsOf(outDirectory, filenames)).toEqual([
      '<fake-mxl sheets="2"/>',
      '<fake-mxl sheets="3 4"/>',
      '<fake-mxl sheets="6"/>',
    ]);
    expect(result.excludedSheets).toEqual([1, 5]);
  });

  it('a page that alone holds two movements keeps the later one, and a note says the start is missing', async () => {
    const { inputPath, outDirectory } = await scenarioInput('mid-page-split');
    const result = await convertScore(inputPath, outDirectory, options());
    expect(result.status).toBe('done');
    expect(filenamesOf(result)).toEqual([
      'sheet-2/mid-page-split/mid-page-split.mvt1.mxl',
      'sheet-3/mid-page-split/mid-page-split.mvt2.mxl',
      'sheet-4/mid-page-split/mid-page-split.mvt3.mxl',
    ]);
    expect(result.excludedSheets).toEqual([1]);
    expect(result.notes).toEqual([
      'A new piece starts partway down page 3, and the scan engine could keep only one of its two parts, so the start of that page is missing.',
    ]);
  });

  it('a timed-out run ends the salvage: its pages and every later run are reported missing, not dropped', async () => {
    const { inputPath, outDirectory } = await scenarioInput('gap-then-hang');
    const result = await convertScore(inputPath, outDirectory, options(1500));
    expect(result.status).toBe('done');
    expect(filenamesOf(result)).toEqual(['sheet-1/gap-then-hang/gap-then-hang.mvt1.mxl']);
    expect(result.excludedSheets).toEqual([2, 3, 4, 5, 6]);
    expect(result.notes).toEqual(['The scan ran out of time before it could read pages 3, 5 and 6, so they are missing.']);
    expect(result.logTail.match(/--- salvage retry/g)).toHaveLength(2);
  });

  it('all passes share the job\'s one time limit: passes that each fit it alone still stop when it runs out', async () => {
    // Every pass takes 2 s; the job has 5 s. The full pass and the first run fit, the second
    // run is cut off, and the third is never tried.
    const { inputPath, outDirectory } = await scenarioInput('slow-salvage');
    const result = await convertScore(inputPath, outDirectory, options(5000));
    expect(result.status).toBe('done');
    expect(filenamesOf(result)).toEqual(['sheet-1/slow-salvage/slow-salvage.mvt1.mxl']);
    expect(result.excludedSheets).toEqual([2, 3, 4, 5]);
    expect(result.notes).toEqual(['The scan ran out of time before it could read pages 3 and 5, so they are missing.']);
    expect(result.failure).toBeUndefined();
  }, 20_000);

  it('a run that splits and then times out keeps the file it wrote, and reports the score it lost', async () => {
    const { inputPath, outDirectory } = await scenarioInput('split-run-then-hang');
    const result = await convertScore(inputPath, outDirectory, options(1500));
    expect(result.status).toBe('done');
    const filenames = filenamesOf(result);
    expect(filenames).toEqual(['sheets-2-4/split-run-then-hang/split-run-then-hang.mvt1.mxl']);
    expect(await contentsOf(outDirectory, filenames)).toEqual(['<fake-mxl sheets="3 4"/>']);
    expect(result.excludedSheets).toEqual([1, 2]);
    expect(result.notes).toEqual(['The scan ran out of time before it could read page 2, so it is missing.']);
  });

  it('a job deleted during salvage ends at once: no later run starts', async () => {
    const { inputPath, outDirectory } = await scenarioInput('gap-then-hang');
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 2500);
    const started = Date.now();
    const result = await convertScore(inputPath, outDirectory, options(), controller.signal);
    expect(result.status).toBe('failed');
    expect(result.failure?.detail).toBe('The job was deleted while it was running.');
    expect(Date.now() - started).toBeLessThan(4500);
    await expect(readFile(join(outDirectory, 'sheets-5-6/gap-then-hang/gap-then-hang.mxl'))).rejects.toThrow();
  });

  it('salvagedMovementNameOf numbers a plain, a `.mvtnull.` and an engine-numbered file alike', () => {
    expect(salvagedMovementNameOf('sheets-1-4/heaven.mxl', 1)).toBe('sheets-1-4/heaven.mvt1.mxl');
    expect(salvagedMovementNameOf('sheet-3/heaven.mvtnull.mxl', 2)).toBe('sheet-3/heaven.mvt2.mxl');
    expect(salvagedMovementNameOf('sheets-6-9/book/heaven.mvt1.mxl', 3)).toBe('sheets-6-9/book/heaven.mvt3.mxl');
    expect(salvagedMovementNameOf('sheet-2/h.mvt.x/score.mxl', 4)).toBe('sheet-2/h.mvt.x/score.mvt4.mxl');
  });

  it('redoRunsOf splits a run at its scores\' edges; a shared page goes alone; an unreadable log goes page by page', () => {
    expect(redoRunsOf([2, 3, 4], [[2], [3, 4]])).toEqual([[2], [3, 4]]);
    expect(redoRunsOf([1, 2, 3, 4, 5, 6], [[1, 2, 3], [3, 4, 5, 6]])).toEqual([[1, 2], [3], [4, 5, 6]]);
    expect(redoRunsOf([2, 3, 4], [])).toEqual([[2], [3], [4]]);
    expect(redoRunsOf([2, 3, 4], [[2], [3]])).toEqual([[2], [3], [4]]);
    expect(redoRunsOf([2, 3, 4], [[2, 3, 4], [9]])).toEqual([[2], [3], [4]]);
  });

  it('exportedScoreSheetsOf reads the sheets of each export from the REAL 5.10.2 Heaven log line', () => {
    const log = [
      'INFO  [heaven_meko_bi_c]           PartwiseBuilder 2706 | Exporting sheet(s): [#1#2#3#4]',
      'INFO  [heaven_meko_bi_c]           PartwiseBuilder 2706 | Exporting sheet(s): [#6#7#8#9]',
    ].join('\n');
    expect(exportedScoreSheetsOf(log)).toEqual([
      [1, 2, 3, 4],
      [6, 7, 8, 9],
    ]);
    expect(exportedScoreSheetsOf('nothing exported')).toEqual([]);
  });

  it('contiguousRunsOf groups ascending sheets into runs of consecutive pages', () => {
    expect(contiguousRunsOf([1, 2, 3, 4, 6, 7, 8, 9])).toEqual([
      [1, 2, 3, 4],
      [6, 7, 8, 9],
    ]);
    expect(contiguousRunsOf([2])).toEqual([[2]]);
    expect(contiguousRunsOf([1, 3, 5])).toEqual([[1], [3], [5]]);
    expect(contiguousRunsOf([])).toEqual([]);
  });

  it('exportedScoreCountOf counts every ScoreExporter line — the REAL 5.10.2 Heaven log wrote two to one path', () => {
    const heavenLog = [
      'INFO  [heaven_meko_bi_c]                      Book 543  | Created scores: [{Score null}, {Score null}]',
      'INFO  [heaven_meko_bi_c]           PartwiseBuilder 2706 | Exporting sheet(s): [#1#2#3#4]',
      'INFO  [heaven_meko_bi_c]             ScoreExporter 164  | Score heaven_meko_bi_c.mvtnull exported to D:\\work\\out\\heaven_meko_bi_c.mvtnull.mxl',
      'INFO  [heaven_meko_bi_c]           PartwiseBuilder 2706 | Exporting sheet(s): [#6#7#8#9]',
      'INFO  [heaven_meko_bi_c]             ScoreExporter 164  | Score heaven_meko_bi_c.mvtnull exported to D:\\work\\out\\heaven_meko_bi_c.mvtnull.mxl',
    ].join('\n');
    expect(exportedScoreCountOf(heavenLog)).toBe(2);
    expect(exportedScoreCountOf('WARN  [book]  Book 632 | Could not export score book.mvt1')).toBe(0);
  });
});

describe('large pages (#14) — a page the engine refuses is retried once at a fitted DPI', () => {
  it('an ordinary book is read at 400 DPI in one pass, with no note', async () => {
    const { inputPath, outDirectory } = await scenarioInput('ok');
    const result = await convertScore(inputPath, outDirectory, options());
    expect(result.status).toBe('done');
    expect(result.logTail).toContain('[fake] pdfResolution=400');
    expect(result.logTail).not.toContain('retry at');
    expect(result.notes).toBeUndefined();
  });

  it('Abode: refused at 400 DPI, retried ONCE at 308 from the logged size, and the notes say so', async () => {
    const { inputPath, outDirectory } = await scenarioInput('large-pages');
    const result = await convertScore(inputPath, outDirectory, options());
    expect(result.status).toBe('done');
    expect(result.movements.map((movement) => movement.filename)).toEqual(['large-pages/large-pages.mxl']);
    expect(result.excludedSheets).toBeUndefined(); // retried, not salvaged away
    expect(result.logTail).toContain('retry at 308 DPI');
    expect(result.logTail).not.toContain('salvage retry');
    expect(result.notes).toEqual([
      "The pages are large (12.6 × 16.6 in), so they were read at 308 DPI instead of 400 to stay under the scan engine's 20-megapixel page limit.",
    ]);
  });

  it('a refusal without its `Loaded image` line still fits, from the count alone', async () => {
    const { inputPath, outDirectory } = await scenarioInput('large-pages-no-size');
    const result = await convertScore(inputPath, outDirectory, options());
    expect(result.status).toBe('done');
    expect(result.logTail).toContain('retry at 308 DPI');
    expect(result.notes).toEqual([expect.stringMatching(/^The pages are large, so they were read at 308 DPI/)]);
  });

  it('a page too large even at 300 DPI fails as page-too-large, naming the size the log reported — no retry', async () => {
    const { inputPath, outDirectory } = await scenarioInput('poster');
    const result = await convertScore(inputPath, outDirectory, options());
    expect(result.status).toBe('failed');
    expect(result.failure?.class).toBe('page-too-large');
    expect(result.failure?.detail).toContain('24.0 × 36.0 in (9600 × 14400 pixels at 400 DPI)');
    expect(result.failure?.detail).toContain('even at 300 DPI');
    expect(result.logTail).not.toContain('retry');
  });

  it('a TIMED-OUT pass is never refitted, even with a refusal in its log — the job ends at one timeout', async () => {
    const { inputPath, outDirectory } = await scenarioInput('large-pages-then-hang');
    const result = await convertScore(inputPath, outDirectory, options(1500));
    expect(result.failure?.class).toBe('timeout');
    expect(result.logTail).not.toContain('retry at');
    expect(result.logTail.match(/\[fake\] pdfResolution=/g)).toHaveLength(1);
  });

  it('an image over the limit fails as page-too-large — no DPI can shrink it, and salvage must not run', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'omr-test-'));
    temporaryDirectories.push(directory);
    const inputPath = join(directory, 'too-large-image.png');
    await writeFile(inputPath, 'too-large-image.png');
    const result = await convertScore(inputPath, join(directory, 'out'), options());
    expect(result.failure?.class).toBe('page-too-large');
    expect(result.failure?.detail).toContain('image is larger');
    expect(result.logTail).not.toContain('salvage retry');
  });
});

describe('JVM heap sizing — the OMR_JAVA_MAX_HEAP knob', () => {
  it('a configured heap reaches the engine process as AUDIVERIS_OPTS (the fake echoes it)', async () => {
    const { inputPath, outDirectory } = await scenarioInput('ok');
    const result = await convertScore(inputPath, outDirectory, {
      ...options(),
      javaMaxHeap: '6g',
    });
    expect(result.status).toBe('done');
    expect(result.logTail).toContain('AUDIVERIS_OPTS=-Xmx6g');
  });

  it('no configured heap means no AUDIVERIS_OPTS override — the engine default stands', async () => {
    const { inputPath, outDirectory } = await scenarioInput('ok');
    const result = await convertScore(inputPath, outDirectory, options());
    expect(result.status).toBe('done');
    expect(result.logTail).not.toContain('AUDIVERIS_OPTS=');
  });

  it('validateJavaMaxHeap accepts -Xmx grammar and rejects everything else, loudly', () => {
    expect(validateJavaMaxHeap('6g')).toBe('6g');
    expect(validateJavaMaxHeap('4096m')).toBe('4096m');
    expect(validateJavaMaxHeap('512K')).toBe('512K');
    expect(validateJavaMaxHeap('8589934592')).toBe('8589934592'); // bare bytes are legal
    for (const bad of ['', '6 g', '-Xmx6g', '6gb', 'lots', '1.5g']) {
      expect(() => validateJavaMaxHeap(bad)).toThrow(/OMR_JAVA_MAX_HEAP/);
    }
  });
});

describe('log parsing helpers', () => {
  it('extracts broken sheets — including the REAL 5.10.2 log shapes', () => {
    // The real batch log (verified against the corpus's Bue m'ani): the ordinal lives in
    // the book tag, not after the word "sheet".
    expect(brokenSheetsOf("INFO  [Bue_m'ani#2]  SheetStub 1194 | Sheet Bue_m'ani#2 flagged as invalid.")).toEqual([2]);
    expect(brokenSheetsOf("WARN  [Bue_m'ani#2]  Book 2044 | Error processing stub")).toEqual([2]);
    // The fake/simple shapes still parse.
    expect(brokenSheetsOf('Sheet #2 flagged invalid — export aborted')).toEqual([2]);
    expect(brokenSheetsOf('Error processing on sheet 3\nsheet #5 invalid')).toEqual([3, 5]);
    expect(brokenSheetsOf('all sheets fine')).toEqual([]);
    // Negated phrasing must not exclude a healthy page from the salvage (review note).
    expect(brokenSheetsOf('sheet #4 processed without error')).toEqual([]);
    expect(brokenSheetsOf('no error on sheet 6')).toEqual([]);
  });

  it('extracts the total sheet count — stated, or the highest ordinal the run touched', () => {
    expect(totalSheetsOf('Book badsheet has 3 sheets')).toBe(3);
    expect(totalSheetsOf('sheets: 12')).toBe(12);
    // The real batch log states no total; stub/sheet/image ordinals carry it.
    expect(totalSheetsOf('End of Stub#1\nStored /sheet#2/sheet#2.xml\nLoaded image #2')).toBe(2);
    expect(totalSheetsOf('nothing here')).toBeNull();
  });

  it('a hostile long line is read in linear time (review 2026-10-26: 40,000 digits took 3.8 s)', () => {
    // 100,000 characters: instant when linear, about 25 s if a quadratic pattern came back —
    // long enough to fail the bound, short enough to fail rather than hang the suite.
    const hostileLines = [
      '1'.repeat(100_000),
      `${'1'.repeat(50_000)}${' '.repeat(50_000)}`,
      `sheet ${' '.repeat(100_000)}`,
      `Sheet #${'9'.repeat(100_000)} flagged as invalid`,
      'stub #1 '.repeat(12_500),
    ];
    for (const line of hostileLines) {
      const startedAt = Date.now();
      totalSheetsOf(line);
      brokenSheetsOf(line);
      expect(Date.now() - startedAt).toBeLessThan(1000);
    }
  });
});
