import fs from 'node:fs';
import path from 'node:path';

function usage() {
  console.error('Usage: node replay-terminal.js <pty_session.log>');
  process.exit(1);
}

function hexToBuffer(hex) {
  return Buffer.from(hex, 'hex');
}

function parseLog(text) {
  const events = [];
  let cols = 80;
  let rows = 24;

  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const kind = line[0];

    if (kind === 'S') {
      const colsMatch = line.match(/cols=(\d+)/);
      const rowsMatch = line.match(/rows=(\d+)/);
      if (colsMatch) cols = Number(colsMatch[1]);
      if (rowsMatch) rows = Number(rowsMatch[1]);
      continue;
    }

    if (kind === 'Z') {
      const parts = line.split(/\s+/);
      if (parts.length >= 4) {
        events.push({ kind: 'resize', cols: Number(parts[2]), rows: Number(parts[3]) });
      }
      continue;
    }

    if (kind === 'I' || kind === 'O') {
      const parts = line.split(/\s+/);
      if (parts.length >= 3) {
        events.push({ kind, data: hexToBuffer(parts[2]) });
      }
    }
  }

  return { cols, rows, events };
}

function printSummary(session) {
  let inBytes = 0;
  let outBytes = 0;
  let resizes = 0;

  for (const event of session.events) {
    if (event.kind === 'I') inBytes += event.data.length;
    else if (event.kind === 'O') outBytes += event.data.length;
    else if (event.kind === 'resize') resizes += 1;
  }

  console.log(`session: ${session.cols}x${session.rows}`);
  console.log(`events: ${session.events.length}`);
  console.log(`input bytes: ${inBytes}`);
  console.log(`output bytes: ${outBytes}`);
  console.log(`resizes: ${resizes}`);
}

async function tryReplayWithXterm(session) {
  let Terminal;
  try {
    const mod = await import('@xterm/headless');
    Terminal = mod.Terminal || mod.default?.Terminal;
  } catch {
    return false;
  }
  if (!Terminal) return false;

  const term = new Terminal({
    cols: session.cols,
    rows: session.rows,
    allowProposedApi: true,
    scrollback: 1000,
  });

  const writeChunk = (data) => new Promise((resolve) => {
    term.write(data, resolve);
  });

  for (const event of session.events) {
    if (event.kind === 'resize') {
      term.resize(event.cols, event.rows);
    } else if (event.kind === 'O') {
      await writeChunk(event.data.toString('utf8'));
    }
  }

  console.log('');
  console.log(`xterm-headless final screen (${term.cols}x${term.rows}):`);
  for (let row = 0; row < term.rows; row++) {
    const line = term.buffer.active.getLine(row);
    const text = line ? line.translateToString(true) : '';
    console.log(`${String(row).padStart(2, ' ')}|${text}`);
  }
  return true;
}

async function main() {
  const file = process.argv[2];
  if (!file) usage();

  const abs = path.resolve(file);
  const text = fs.readFileSync(abs, 'utf8');
  const session = parseLog(text);

  printSummary(session);

  const replayed = await tryReplayWithXterm(session);
  if (!replayed) {
    console.log('');
    console.log('xterm-headless not installed.');
    console.log('Install in testbed/cli with: npm install @xterm/headless');
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
