// A stand-in for `claude -p --output-format stream-json` in tests: reads the
// prompt from stdin and answers in Claude Code's event format. The answer
// quotes the prompt's ENGINE DATA heading and the question, so a test can
// check what the server put in the prompt. `fail` as the first argument makes
// it exit with an error instead; `slow` makes it wait to be killed. It reports
// the `--model` it was given (or "fake-default") as Claude does when it
// starts, and its answer ends with the `--effort` it was given.
const mode = process.argv[2];
const flag = (name) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : null;
};
let prompt = '';
process.stdin.setEncoding('utf-8');
process.stdin.on('data', (chunk) => (prompt += chunk));
process.stdin.on('end', () => {
  if (mode === 'fail') {
    process.stderr.write('not logged in\n');
    process.exit(1);
  }
  if (mode === 'slow') {
    setTimeout(() => {}, 60_000);
    return;
  }
  const send = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
  send({ type: 'system', subtype: 'init', tools: [], model: flag('--model') ?? 'fake-default' });
  send({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'mcp__chess__analyze_position', input: { moves: ['Nf3'] } }] } });
  const engine = prompt.split('\n').find((l) => l.startsWith('ENGINE DATA')) ?? 'no engine data';
  const question = prompt.split("PLAYER'S QUESTION\n")[1]?.trim() ?? '';
  const tools = prompt.includes('analyze_position') ? 'with tools' : 'no tools';
  const effort = flag('--effort') ? ` | effort ${flag('--effort')}` : '';
  send({ type: 'result', subtype: 'success', is_error: false, result: `${engine} | ${question} | ${tools}${effort}` });
});
