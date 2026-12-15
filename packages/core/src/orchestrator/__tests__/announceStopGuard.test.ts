/** announce-then-stop guard — the pure detector + the once-per-turn decision. */
import { describe, it, expect } from 'vitest';
import {
  detectAnnounceStop,
  decideAnnounceStop,
  resolveAnnounceStopGuard,
  buildAnnounceStopReminder,
  closingWindow,
  stripNonVoice,
} from '../announceStopGuard.js';

type Row = { name: string; text: string; toolsRan?: boolean; announces: boolean; blocker?: boolean; subAgent?: boolean };

const LONG_FILLER = 'The migration touched the parser, the loader and the cache. '.repeat(20);

const ROWS: Row[] = [
  // ── the two real specimens ──
  { name: 'real 1: promise of work it could do now', text: 'I have NOT yet run any of the retest; I will start once I have read the desktop-control skill.', announces: true, blocker: false },
  { name: "real 2: legitimate wait on an outside event", text: "I will send the '[package-feedback] …' one line per item as soon as the restart lands.", announces: true, blocker: true },

  // ── plain announcements that must fire (no blocker) ──
  { name: 'I will start X now', text: 'The config is in place. I will start the tests now.', announces: true, blocker: false, toolsRan: true },
  { name: "I'll run", text: "Dependencies are installed. I'll run the build next.", announces: true, blocker: false },
  { name: 'curly apostrophe', text: 'Everything is read. I’ll write the patch.', announces: true, blocker: false },
  { name: 'I am going to', text: 'I am going to rewrite the loader and rerun the checks.', announces: true, blocker: false },
  { name: "I'm going to", text: "I'm going to fix the failing import.", announces: true, blocker: false },
  { name: 'I am about to', text: 'I am about to deploy the worker.', announces: true, blocker: false },
  { name: 'next I will (last sentence)', text: 'Step one is done and verified. Next I will update the docs.', announces: true, blocker: false },
  { name: "Next I'll as the last sentence after a long body", text: `${LONG_FILLER}\nNext I'll rerun the suite.`, announces: true, blocker: false },
  { name: 'then I will', text: 'The schema is created. Then I will migrate the data.', announces: true, blocker: false },
  { name: 'I will now', text: 'Plan agreed above. I will now implement it.', announces: true, blocker: false },
  { name: 'let me now', text: 'Let me now check the logs.', announces: true, blocker: false },
  { name: 'let me (bare)', text: 'The test failed. Let me fix the assertion.', announces: true, blocker: false },
  { name: 'my next step is to', text: 'My next step is to run the migration on a copy.', announces: true, blocker: false },
  { name: "I'll proceed to", text: "I'll proceed to implement the change.", announces: true, blocker: false },
  { name: 'I will begin', text: 'I will begin the retest.', announces: true, blocker: false },
  { name: 'I will then go ahead and', text: 'Reviewed. I will then go ahead and push the branch.', announces: true, blocker: false },
  { name: 'announcement after tools ran, weak verb', text: 'Read both files. I will look into the cache layer.', toolsRan: true, announces: true, blocker: false },
  { name: 'bulleted next step', text: 'Status:\n- parser fixed\n- I will run the full suite', announces: true, blocker: false },
  { name: 'announce then summary line still in the closing three sentences', text: 'I will rebuild the image. It takes a minute. Done for now.', announces: true, blocker: false },

  { name: 'second occurrence in the same sentence', text: 'I will be waiting for the build, then I will push the branch.', announces: true, blocker: true },

  // ── announcements with a stated blocker (no fire) ──
  { name: 'waiting on the user answer', text: 'I will apply the change after you approve the plan.', announces: true, blocker: true },
  { name: 'waiting for approval phrase', text: 'I will deploy once you give the go-ahead.', announces: true, blocker: true },
  { name: 'needs your go', text: 'This needs your go before I will touch production. I will then run the migration.', announces: true, blocker: true },
  { name: 'waiting for a build', text: 'I will send the report when the build finishes.', announces: true, blocker: true },
  { name: 'waiting for another agent', text: 'I am waiting for the other agent to reply, then I will merge.', announces: true, blocker: true },
  { name: 'blocked on', text: 'Blocked on the credentials from the owner. I will run the import once they arrive.', announces: true, blocker: true },
  { name: 'scheduled time', text: 'I will check again at the next scheduled run.', announces: true, blocker: true },
  { name: 'clock time', text: 'I will post the digest at 9 am.', announces: true, blocker: true },
  { name: 'running background job', text: 'The background job is running. I will collect the output when it is done.', announces: true, blocker: true },
  { name: 'ends with a question to the user', text: 'I will start with the schema change. Is that the right order?', announces: true, blocker: true },

  // ── NOT announcements ──
  { name: 'question to the user', text: 'Shall I run the build now?', announces: false },
  { name: 'question: do you want me to', text: 'Do you want me to start the migration?', announces: false },
  { name: 'offer: I can ... if you want', text: 'The tests pass. I can run the integration suite as well if you want.', announces: false },
  { name: 'offer: let me know', text: 'Everything is merged. Let me know if you want me to deploy it.', announces: false },
  { name: 'offer: happy to', text: 'Done. I am happy to extend this to the other module.', announces: false },
  { name: 'conditional start', text: 'If the build fails, I will look at the log.', announces: false },
  { name: 'non-first-person: the job will start', text: 'The job will start at the next tick and write its own log.', announces: false },
  { name: 'non-first-person: the script will send', text: 'The script I launched will send the report when it ends.', announces: false },
  { name: 'past tense', text: 'I started the build, ran the tests and fixed the import.', announces: false },
  { name: 'past progressive', text: 'I was going to run it, but the result is already in the file.', announces: false },
  { name: 'code block with a promise', text: 'Result is below.\n```\necho "I will start the tests now"\n```\nAll green.', announces: false },
  { name: 'inline code', text: 'The log line reads `I will start the tests now` and is expected.', announces: false },
  { name: 'quoted text', text: 'The agent wrote "I will start the tests now" in its previous message; that was wrong and is fixed.', announces: false },
  { name: 'blockquote', text: 'The note said:\n> I will run the deploy tomorrow\nIt has been removed.', announces: false },
  { name: 'reported speech about others', text: 'The reviewer said they will run the suite; the result is attached.', announces: false },
  { name: 'announcement only in the middle of a long message', text: `I will start by listing the files. ${LONG_FILLER}\nAll of that is done and verified. The change is complete.`, announces: false },
  { name: 'state verbs are not work', text: 'I will be here if the result needs another look. I will keep this note.', announces: false },
  { name: 'weak verb with no tools run (conversation)', text: 'Good question. I will look at it more closely.', toolsRan: false, announces: false },
  { name: 'sub-agent report', text: 'Findings listed above. I will start the fix next.', subAgent: true, announces: false },
  { name: 'empty', text: '', announces: false },
  { name: 'very short', text: 'Done.', announces: false },

  // ── ten ordinary correct final answers (must not fire) ──
  { name: 'ok 1', text: 'The bug was in `parse()`: it dropped the last token. Fixed in parser.ts and covered by a test. All 42 tests pass.', announces: false },
  { name: 'ok 2', text: 'The server listens on port 4000 and reads its config from the master env file. Nothing else to change.', announces: false },
  { name: 'ok 3', text: 'Three files differ: a.ts (new export), b.ts (renamed helper), c.ts (test). The diff is clean and builds.', announces: false },
  { name: 'ok 4', text: 'Yes, that works. The default is off, so existing installs are unaffected.', announces: false },
  { name: 'ok 5', text: 'Summary:\n- Added the detector\n- Added 40 tests\n- Wired both loops\nAll checks pass.', announces: false },
  { name: 'ok 6', text: 'The cause is a stale cache entry. Clearing it fixed the symptom; the root fix is merged and verified against the log.', announces: false },
  { name: 'ok 7', text: 'The answer is 42. The calculation: 6 * 7 = 42, checked twice.', announces: false },
  { name: 'ok 8', text: 'I checked the three call sites. None of them passes the flag, so the change is safe. The release is ready for your review.', announces: false },
  { name: 'ok 9', text: 'The migration finished: 1,204 rows moved, 0 failed. The old table is untouched and can be dropped later.', announces: false },
  { name: 'ok 10', text: 'Not possible with the current API: the endpoint has no filter. The workaround is to fetch all rows and filter locally, which I did.', announces: false },
];

describe('announce-stop detector table', () => {
  it('has at least 40 cases', () => {
    expect(ROWS.length).toBeGreaterThanOrEqual(40);
  });

  for (const r of ROWS) {
    it(r.name, () => {
      const out = detectAnnounceStop({ text: r.text, toolsRan: r.toolsRan ?? true, subAgent: r.subAgent });
      expect(out.announces).toBe(r.announces);
      if (r.announces) {
        expect(out.phrases.length).toBeGreaterThan(0);
        expect(out.blockerStated).toBe(!!r.blocker);
      } else {
        expect(out.phrases).toEqual([]);
      }
    });
  }
});

describe('text handling', () => {
  it('strips code, quotes and blockquotes', () => {
    const t = stripNonVoice('a `b` c\n```\nI will x\n```\n> I will y\n"I will z" end');
    expect(t).not.toMatch(/I will/);
  });

  it('closing window is at most 3 sentences', () => {
    expect(closingWindow('One. Two. Three. Four. Five.').length).toBe(3);
  });

  it('the phrase is clipped', () => {
    const r = detectAnnounceStop({ text: `I will ${'run the very long thing '.repeat(20)}now.`, toolsRan: true });
    expect(r.announces).toBe(true);
    expect(r.phrases[0]!.length).toBeLessThanOrEqual(140);
  });
});

describe('lever resolution', () => {
  it('on / true / 1 enable, everything else is off', () => {
    expect(resolveAnnounceStopGuard({ CORTEX_ANNOUNCE_STOP_GUARD: 'on' } as any)).toBe(true);
    expect(resolveAnnounceStopGuard({ CORTEX_ANNOUNCE_STOP_GUARD: 'ON ' } as any)).toBe(true);
    expect(resolveAnnounceStopGuard({ CORTEX_ANNOUNCE_STOP_GUARD: 'true' } as any)).toBe(true);
    expect(resolveAnnounceStopGuard({ CORTEX_ANNOUNCE_STOP_GUARD: 'off' } as any)).toBe(false);
    expect(resolveAnnounceStopGuard({ CORTEX_ANNOUNCE_STOP_GUARD: '' } as any)).toBe(false);
    expect(resolveAnnounceStopGuard({} as any)).toBe(false);
  });
});

describe('decideAnnounceStop', () => {
  const on = { CORTEX_ANNOUNCE_STOP_GUARD: 'on' } as any;
  const text = 'Everything is read. I will start the tests now.';
  it('fires once with the plain correction text', () => {
    const d = decideAnnounceStop({ env: on, text, toolsRan: true, subAgent: false, alreadyFiredThisTurn: false });
    expect(d.action).toBe('fire');
    expect(d.reminder).toContain('A turn that ends is not continued by anyone: do that work now in this turn.');
    expect(d.reminder).toContain('«I will start the tests now.»');
    expect(d.reminder).toBe(buildAnnounceStopReminder(d.phrase));
  });
  it('lets a second announcement through', () => {
    const d = decideAnnounceStop({ env: on, text, toolsRan: true, subAgent: false, alreadyFiredThisTurn: true });
    expect(d.action).toBe('let-through');
    expect(d.reminder).toBeNull();
  });
  it('does nothing when a blocker is stated', () => {
    const d = decideAnnounceStop({ env: on, text: 'I will send the report when the build finishes.', toolsRan: true, subAgent: false, alreadyFiredThisTurn: false });
    expect(d.action).toBe('none');
    expect(d.blockerStated).toBe(true);
  });
  it('does nothing when the lever is off', () => {
    expect(decideAnnounceStop({ env: {} as any, text, toolsRan: true, subAgent: false, alreadyFiredThisTurn: false }).action).toBe('none');
  });
  it('does nothing in a sub-agent', () => {
    expect(decideAnnounceStop({ env: on, text, toolsRan: true, subAgent: true, alreadyFiredThisTurn: false }).action).toBe('none');
  });
});
