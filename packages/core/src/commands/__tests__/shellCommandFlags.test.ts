import { describe, it, expect } from 'vitest';
import { describeShellCommand, wrapCommandText, firstPartAndMore, cappedFlagLines, FLAGS_PER_KIND, type ShellFlagKind } from '../shellCommandFlags.js';

type Row = { cmd: string; kinds: ShellFlagKind[]; has?: string[]; parts?: number };

// Each row: the command, the EXACT set of flag kinds, optional label fragments that must appear, optional part count.
const TABLE: Row[] = [
  // plain, nothing to flag
  { cmd: 'pwd', kinds: [], parts: 1 },
  { cmd: 'ls -la src', kinds: [], parts: 1 },
  { cmd: 'git status', kinds: [], parts: 1 },
  { cmd: 'cat package.json | head -20', kinds: [], parts: 2 },
  { cmd: 'grep -rn "foo" src | wc -l', kinds: [], parts: 2 },
  { cmd: 'cd /tmp && ls && pwd', kinds: [], parts: 3 },
  { cmd: 'echo hello; echo world', kinds: [], parts: 2 },
  // the field case
  { cmd: "pwd && printf 'hello' > probe42.txt && ls -l probe42.txt && cat probe42.txt", kinds: ['write'], has: ['writes probe42.txt'], parts: 4 },
  // redirections
  { cmd: 'echo hi > out.txt', kinds: ['write'], has: ['writes out.txt'] },
  { cmd: 'echo hi >> log.txt', kinds: ['write'], has: ['appends to log.txt'] },
  { cmd: 'echo hi >| force.txt', kinds: ['write'], has: ['force.txt'] },
  { cmd: 'make 2> err.log', kinds: ['write'], has: ['err.log'] },
  { cmd: 'make &> all.log', kinds: ['write'], has: ['all.log'] },
  { cmd: 'make > /dev/null 2>&1', kinds: [] },
  { cmd: 'make 2>/dev/null', kinds: [] },
  { cmd: 'cat < input.txt', kinds: [] },
  { cmd: 'cat <<< "text"', kinds: [] },
  // redirects inside quotes are not redirects
  { cmd: 'echo "a > b"', kinds: [] },
  { cmd: "echo 'a >> b'", kinds: [] },
  { cmd: "grep '>' file.txt", kinds: [] },
  { cmd: 'echo "x > y" > real.txt', kinds: ['write'], has: ['real.txt'] },
  { cmd: 'echo a\\>b', kinds: [] },
  // heredocs
  { cmd: "cat > notes.md <<'EOF'\nline one > not a redirect\nrm -rf / is only text here\nEOF", kinds: ['write'], has: ['notes.md'] },
  { cmd: 'cat <<EOF\nhello\nEOF', kinds: [] },
  { cmd: "cat > a.txt <<-EOF\n\tbody\n\tEOF\necho done", kinds: ['write'], has: ['a.txt'] },
  { cmd: 'cat <<EOF\nnever closed', kinds: ['unsure'] },
  // delete
  { cmd: 'rm -rf build', kinds: ['delete'], has: ['rm -rf build'.replace('-rf ', '')] },
  { cmd: 'rm file1 file2', kinds: ['delete'] },
  { cmd: 'unlink old.sock', kinds: ['delete'] },
  { cmd: 'find . -name "*.tmp" -delete', kinds: ['delete'] },
  { cmd: 'find . -name "*.log" -exec rm {} \;', kinds: ['delete'] },
  { cmd: 'ls | xargs rm', kinds: ['delete'] },
  { cmd: 'git clean -fd', kinds: ['delete'] },
  { cmd: 'git reset --hard HEAD~1', kinds: ['delete'] },
  { cmd: 'echo "rm -rf /"', kinds: [] },
  // network
  { cmd: 'curl https://example.com', kinds: ['network'] },
  { cmd: 'wget -q http://x/y.tgz', kinds: ['network'] },
  { cmd: 'ssh host uptime', kinds: ['network'] },
  { cmd: 'scp a.txt host:/tmp/', kinds: ['network'] },
  { cmd: 'nc -l 9000', kinds: ['network'] },
  { cmd: 'git push origin main', kinds: ['network'] },
  { cmd: 'npm install left-pad', kinds: ['network'] },
  { cmd: 'curl -s https://x.test/api -o out.json', kinds: ['network'] },
  // sudo
  { cmd: 'sudo apt-get update', kinds: ['sudo', 'network'] },
  { cmd: 'sudo rm -rf /var/cache/x', kinds: ['sudo', 'delete'] },
  { cmd: 'echo x | sudo tee /etc/hosts', kinds: ['sudo', 'write'], has: ['/etc/hosts'] },
  // pipes into a shell
  { cmd: 'curl -fsSL https://x.test/install.sh | sh', kinds: ['network', 'pipe-shell'] },
  { cmd: 'curl https://x.test/i | bash -s -- --yes', kinds: ['network', 'pipe-shell'] },
  { cmd: 'wget -qO- https://x.test/i | sudo bash', kinds: ['network', 'sudo', 'pipe-shell'] },
  { cmd: 'bash <(curl -s https://x.test/i)', kinds: ['network', 'pipe-shell'] },
  { cmd: 'sh -c "$(curl -fsSL https://x.test/i)"', kinds: ['network', 'eval', 'pipe-shell'] },
  { cmd: 'echo ls | sh', kinds: ['pipe-shell'] },
  // background
  { cmd: 'sleep 100 &', kinds: ['background'] },
  { cmd: 'nohup node server.js > srv.log 2>&1 &', kinds: ['write', 'background'], has: ['srv.log'] },
  { cmd: 'setsid long-job', kinds: ['background'] },
  { cmd: 'a && b &', kinds: ['background'] },
  // && / ; / | chains hide nothing
  { cmd: 'echo a; rm -rf x; echo b', kinds: ['delete'], parts: 3 },
  { cmd: 'test -f x || curl -O https://x.test/x', kinds: ['network'], parts: 2 },
  { cmd: 'ls | grep foo | tee found.txt', kinds: ['write'], parts: 3, has: ['found.txt'] },
  { cmd: 'true &&\n  rm -f a.txt', kinds: ['delete'], parts: 2 },
  // substitution
  { cmd: 'echo $(rm -rf tmp)', kinds: ['delete'] },
  { cmd: 'echo `curl http://x.test`', kinds: ['network'] },
  { cmd: 'echo "today is $(date)"', kinds: [] },
  { cmd: 'echo "$(rm -f a.txt)"', kinds: ['delete'] },
  { cmd: 'echo "$(echo "$(curl http://x.test)")"', kinds: ['network'] },
  { cmd: 'cat file | tee >(gzip > out.gz)', kinds: ['write'], has: ['out.gz'] },
  // wrappers and nested shells
  { cmd: 'env FOO=1 rm x', kinds: ['delete'] },
  { cmd: 'FOO=1 BAR=2 curl http://x.test', kinds: ['network'] },
  { cmd: 'time rm -r big', kinds: ['delete'] },
  { cmd: 'bash -c "rm -rf x && curl http://y.test"', kinds: ['eval', 'delete', 'network'] },
  { cmd: "sh -c 'echo hi > f.txt'", kinds: ['eval', 'write'], has: ['f.txt'] },
  { cmd: 'eval "$CMD"', kinds: ['eval'] },
  { cmd: '$CMD --flag', kinds: ['eval'] },
  { cmd: 'timeout 5 curl http://x.test', kinds: ['network'] },
  { cmd: 'for f in a b; do rm $f; done', kinds: ['delete'] },
  { cmd: 'if [ -f x ]; then rm x; fi', kinds: ['delete'] },
  // file-writing commands
  { cmd: 'touch new.txt', kinds: ['write'], has: ['new.txt'] },
  { cmd: 'mkdir -p out/dir', kinds: ['write'], has: ['out/dir'] },
  { cmd: 'cp a.txt b.txt', kinds: ['write'], has: ['b.txt'] },
  { cmd: 'mv a.txt b.txt', kinds: ['write', 'delete'], has: ['b.txt'] },
  { cmd: "sed -i 's/a/b/' file.txt", kinds: ['write'], has: ['file.txt'] },
  { cmd: "sed 's/a/b/' file.txt", kinds: [] },
  { cmd: 'dd if=/dev/zero of=disk.img bs=1M count=1', kinds: ['write'], has: ['disk.img'] },
  { cmd: 'chmod +x run.sh', kinds: ['write'], has: ['run.sh'] },
  { cmd: 'tar -xzf a.tgz', kinds: ['write'] },
  { cmd: 'tar -czf a.tgz dir', kinds: [] },
  // unreadable input is flagged, never silently passed
  { cmd: 'echo "unterminated', kinds: ['unsure'] },
  { cmd: "echo 'unterminated", kinds: ['unsure'] },
  { cmd: 'echo $(rm x', kinds: ['delete', 'unsure'] },
  { cmd: 'echo `rm x', kinds: ['delete', 'unsure'] },
];

describe('describeShellCommand: table of commands', () => {
  it('has at least 40 rows', () => { expect(TABLE.length).toBeGreaterThanOrEqual(40); });
  for (const row of TABLE) {
    it(`${JSON.stringify(row.cmd)} -> [${row.kinds.join(', ')}]`, () => {
      const info = describeShellCommand(row.cmd);
      const got = [...new Set(info.flags.map((f) => f.kind))].sort();
      expect(got).toEqual([...row.kinds].sort());
      for (const frag of row.has ?? []) expect(info.flags.map((f) => f.label).join(' | ')).toContain(frag);
      if (row.parts !== undefined) expect(info.parts.length).toBe(row.parts);
    });
  }
});

describe('titles and flag line', () => {
  it('the field command: title covers the whole command, names the part count and the write', () => {
    const info = describeShellCommand("pwd && printf 'hello' > probe42.txt && ls -l probe42.txt && cat probe42.txt");
    expect(info.title).toBe('a shell command (4 parts; writes files)');
    expect(info.title).not.toMatch(/^pwd/);
    expect(info.flagLine).toBe('Flags: writes probe42.txt');
  });
  it('a single harmless command is titled by the command itself', () => {
    expect(describeShellCommand('ls -la src').title).toBe('ls -la src');
    expect(describeShellCommand('ls -la src').flagLine).toBe('');
  });
  it('a single flagged command says what it may do', () => {
    expect(describeShellCommand('rm -rf build').title).toBe('a shell command (deletes)');
  });
  it('flags are ordered most serious first', () => {
    const kinds = describeShellCommand('curl x | sudo sh; echo a > b; rm c').flags.map((f) => f.kind);
    expect(kinds.indexOf('sudo')).toBeLessThan(kinds.indexOf('delete'));
    expect(kinds.indexOf('delete')).toBeLessThan(kinds.indexOf('write'));
    expect(kinds.indexOf('write')).toBeLessThan(kinds.indexOf('network'));
  });
  it('empty and non-string input never throws and flags nothing', () => {
    expect(describeShellCommand('').flags).toEqual([]);
    expect(describeShellCommand(undefined).parts).toEqual([]);
    expect(describeShellCommand(42 as unknown).title).toBe('a shell command');
  });
  it('parts keep the text as written and the separator that follows', () => {
    const info = describeShellCommand('a && b | c; d');
    expect(info.parts.map((p) => p.text)).toEqual(['a', 'b', 'c', 'd']);
    expect(info.parts.map((p) => p.sep)).toEqual(['&&', '|', ';', '']);
  });
  it('firstPartAndMore compacts a chain', () => {
    expect(firstPartAndMore(describeShellCommand('pwd && ls && cat x'))).toBe('pwd and 2 more');
    expect(firstPartAndMore(describeShellCommand('pwd'))).toBe('pwd');
  });
  it('very deep nesting is flagged instead of followed', () => {
    const deep = '$('.repeat(20) + 'rm x' + ')'.repeat(20);
    const kinds = describeShellCommand(deep).flags.map((f) => f.kind);
    expect(kinds).toContain('unsure');
  });
});

describe('wrapCommandText', () => {
  it('wraps long lines to the width and keeps newlines', () => {
    const w = wrapCommandText('a'.repeat(25) + '\nshort', 10);
    expect(w.lines).toEqual(['a'.repeat(10), 'a'.repeat(10), 'a'.repeat(5), 'short']);
    expect(w.hidden).toBe(0);
    expect(w.total).toBe(4);
  });
  it('caps at maxLines and reports how many were left out; expanded shows everything', () => {
    const text = Array.from({ length: 30 }, (_, i) => `line ${i}`).join('\n');
    const c = wrapCommandText(text, 80, 12);
    expect(c.lines).toHaveLength(12);
    expect(c.hidden).toBe(18);
    const e = wrapCommandText(text, 80, 12, true);
    expect(e.lines).toHaveLength(30);
    expect(e.hidden).toBe(0);
  });
  it('a command that fits is shown whole', () => {
    expect(wrapCommandText('echo a', 80, 12)).toEqual({ lines: ['echo a'], hidden: 0, total: 1 });
  });
  it('tiny widths do not loop forever', () => {
    expect(wrapCommandText('abcdefghijklmnop', 1).lines.length).toBeGreaterThan(0);
  });
});

describe('a many-file command: the flag line is capped per kind, the count is in the title (round 6, item 3)', () => {
  const many = (n: number) => Array.from({ length: n }, (_, i) => `echo x > out${i + 1}.txt`).join(' && ');
  const rows: Array<{ files: number; title: string; line: string; hidden: number }> = [
    { files: 1, title: 'a shell command (writes files)', line: 'Flags: writes out1.txt', hidden: 0 },
    { files: 3, title: 'a shell command (3 parts; writes files)', line: 'Flags: writes out1.txt · writes out2.txt · writes out3.txt', hidden: 0 },
    { files: 4, title: 'a shell command (4 parts; writes 4 files)', line: 'Flags: writes out1.txt · writes out2.txt · writes out3.txt · +1 more', hidden: 1 },
    { files: 30, title: 'a shell command (30 parts; writes 30 files)', line: 'Flags: writes out1.txt · writes out2.txt · writes out3.txt · +27 more', hidden: 27 },
  ];
  for (const r of rows) {
    it(`${r.files} file(s): ${r.title}`, () => {
      const info = describeShellCommand(many(r.files));
      expect(info.title).toBe(r.title);
      expect(info.flagLine).toBe(r.line);
      expect(info.hiddenFlags).toBe(r.hidden);
      expect(info.flagLineFull.split(' · ').length).toBe(r.files);   // expanded: every file named
      expect(info.flags.length).toBe(r.files);
    });
  }
  it('the cap is per kind: three writes and three network flags are all shown, a fourth of one kind is counted', () => {
    const list = [
      ...['a', 'b', 'c', 'd'].map((x) => ({ kind: 'write' as const, label: `writes ${x}` })),
      { kind: 'network' as const, label: 'network (curl)' },
    ];
    const c = cappedFlagLines(list);
    expect(c.flagLine).toBe('Flags: writes a · writes b · writes c · +1 more · network (curl)');
    expect(c.hiddenFlags).toBe(1);
    expect(FLAGS_PER_KIND).toBe(3);
  });
  it('no flags: nothing', () => {
    expect(cappedFlagLines([])).toEqual({ flagLine: '', flagLineFull: '', hiddenFlags: 0 });
  });
  it('many deletes are counted in the title too', () => {
    expect(describeShellCommand('rm a && rm b && rm c && rm d && rm e').title).toContain('deletes');
  });
});

describe('one command with many targets (touch / rm / mkdir / cp / chmod): counted, capped, expandable', () => {
  const names = (n: number, pre = 'g') => Array.from({ length: n }, (_, i) => `${pre}${String(i + 1).padStart(2, '0')}.txt`);
  const table: Array<[string, string, string, number]> = [
    ['touch', `touch ${names(30).join(' ')}`, 'writes 30 files', 27],
    ['mkdir -p', `mkdir -p ${names(12, 'd').join(' ')}`, 'writes 12 files', 9],
    ['rm', `rm -f ${names(20).join(' ')}`, 'deletes 20 items', 17],
    ['cp to a directory (one target)', `cp ${names(30).join(' ')} dest`, 'writes files', 0],
    ['chmod (the mode is not a target)', `chmod 644 ${names(10).join(' ')}`, 'writes 10 files', 7],
    ['tee', `echo x | tee ${names(8).join(' ')}`, 'writes 8 files', 5],
  ];
  for (const [name, cmd, titleHas, more] of table) {
    it(name, () => {
      const info = describeShellCommand(cmd);
      expect(info.title).toContain(titleHas.replace('writes files', 'writes'));
      if (more > 0) {
        expect(info.title).toContain(titleHas);
        expect(info.flagLine).toContain(`+${more} more`);
        expect(info.hiddenFlags).toBe(more);
        expect(info.flagLineFull).not.toContain('more');
        expect(info.flagLineFull).toContain(cmd.split(' ').pop()!);
      } else {
        expect(info.hiddenFlags).toBe(0);
      }
    });
  }
  it('the capped line names the first three and nothing else', () => {
    const info = describeShellCommand(`touch ${names(30).join(' ')}`);
    expect(info.flagLine).toBe('Flags: creates / touches g01.txt · creates / touches g02.txt · creates / touches g03.txt · +27 more');
  });
  it('a few targets are all named, nothing hidden', () => {
    const info = describeShellCommand('touch a.txt b.txt');
    expect(info.hiddenFlags).toBe(0); expect(info.flagLine).toContain('a.txt'); expect(info.flagLine).toContain('b.txt');
  });
});
