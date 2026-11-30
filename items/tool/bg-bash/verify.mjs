import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {existsSync, mkdtempSync, openSync, closeSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as sleep} from 'node:timers/promises';
import {connect} from './rpc.mjs';
import {readJson, socketPath, state} from './state.mjs';

process.umask(0o077);
const root = dirname(fileURLToPath(import.meta.url));
const codex = process.argv[2] ?? 'codex';
const scratch = process.argv[3];
if (!scratch?.startsWith('/')) throw new Error('Provide an absolute writable scratch directory as the second argument');
const managed = process.argv.includes('--managed');
const configuredPermissions = process.argv.includes('--configured-permissions');
const run = mkdtempSync(join(scratch, 'bg-'));
const socket = managed ? socketPath : join(run, 'app.sock');
const serverLog = join(run, 'app-server.log');
const token = 'BG_RESULT_' + randomBytes(8).toString('hex');
const earlyLog = 'BG_EARLY_LOG';
const logLine = '0123456789'.repeat(10);
const logLineCount = 100;
const failureLine = `Fixture rejected the released batch (${token})`;
const failureCode = 23;
const totalStderrBytes = Buffer.byteLength(`${earlyLog}\n${`${logLine}\n`.repeat(logLineCount)}${failureLine}\n`);
writeFileSync(join(run, 'short-fixture.sh'), configuredPermissions ? 'printf "%s\\n" SHORT_SANDBOX_OK\n' : `if (printf write > forbidden.txt) 2>/dev/null; then
  printf '%s\\n' WRITE_UNEXPECTEDLY_ALLOWED
  exit 9
fi
printf '%s\\n' SHORT_SANDBOX_OK
`);
writeFileSync(join(run, 'long-fixture.sh'), `for ((i=0; i<400; i++)); do
  if [[ -f release-long ]]; then
    {
      printf '%s\\n' '${earlyLog}'
      for ((line=0; line<${logLineCount}; line++)); do
        printf '%s\\n' '${logLine}'
      done
      printf '%s\\n' '${failureLine}'
    } >&2
    exit ${failureCode}
  fi
  /bin/sleep 0.25
done
exit 10
`);
const out = openSync(serverLog, 'a');
const tempEnv = {TMPDIR: run, TMP: run, TEMP: run};
const server = !managed && spawn(codex, ['app-server', '--listen', 'unix://' + socket], {
  cwd: run, env: {...process.env, ...tempEnv}, stdio: ['ignore', out, out],
});
closeSync(out);
let started;
let connection;
let serverError;
if (server) server.on('error', (error) => { serverError = error; });
const events = [];
function observe(message) {
  events.push({at: Date.now(), ...message});
}
async function waitFor(description, find, seconds = 70) {
  const deadline = performance.now() + seconds * 1000;
  while (performance.now() < deadline) {
    const value = find();
    if (value) return value;
    if (serverError) throw serverError;
    if (server && server.exitCode !== null) throw new Error(`App Server exited (${server.exitCode}); see ${serverLog}`);
    await sleep(100);
  }
  throw new Error(`Timed out waiting for ${description}`);
}
function completedItems(turnId, type) {
  return events.filter((event) => event.method === 'item/completed' &&
    event.params?.threadId === started.thread.id && event.params.turnId === turnId &&
    event.params.item?.type === type);
}
function mcpCalls(turnId) {
  return completedItems(turnId, 'mcpToolCall')
    .map((event) => {
      const item = event.params.item;
      assert.equal(item.server, 'bg_bash');
      const content = item.result?.content?.find((part) => part.type === 'text');
      assert.ok(content, JSON.stringify(item.error));
      const start = events.find((e) => e.method === 'item/started' && e.params?.turnId === turnId &&
        e.params.item?.id === item.id);
      assert.ok(start, `Missing start event for ${item.tool}`);
      return {tool: item.tool, args: item.arguments, result: JSON.parse(content.text), elapsedMs: event.at - start.at};
    });
}
function saveEvents() {
  const rows = events.map(({method, at, params}) => ({
    at, method,
    threadId: params?.threadId ?? params?.thread?.id,
    turnId: params?.turnId ?? params?.turn?.id,
    status: params?.turn?.status ?? params?.item?.status,
    itemType: params?.item?.type,
    server: params?.item?.server,
    tool: params?.item?.tool,
    arguments: params?.item?.server === 'bg_bash' ? params.item.arguments : undefined,
    phase: params?.item?.phase,
    error: method === 'error' ? params?.error?.message : params?.item?.error,
    text: method === 'item/completed' && params?.item?.type === 'agentMessage' ? params.item.text : undefined,
  }));
  writeFileSync(join(run, 'events.json'), JSON.stringify(rows, null, 2) + '\n');
}
function completed(turnId) {
  return events.find((event) =>
    event.method === 'turn/completed' && event.params.threadId === started.thread.id &&
    event.params.turn.id === turnId);
}

const deadman = setTimeout(() => {
  console.error(`Probe exceeded its deadline. Evidence directory: ${run}`);
  saveEvents();
  connection?.close();
  if (server) server.kill();
  process.exit(1);
}, 220_000);
try {
  console.log(`Evidence directory: ${run}`);
  await waitFor('the App Server socket', () => existsSync(socket), 12);
  connection = connect(socket, observe);
  await connection.initialize('waystone-bg-bash-probe');
  started = await connection.call('thread/start', {
    cwd: run,
    ...(configuredPermissions ? {} : {sandbox: 'read-only'}),
    approvalPolicy: 'never',
    ephemeral: true,
    config: {
      model_reasoning_effort: 'low',
      mcp_servers: {
        bg_bash: {
          command: process.execPath,
          args: [join(root, 'server.mjs')],
          cwd: run,
          startup_timeout_sec: 12,
          tool_timeout_sec: 20,
          required: true,
          env: {...tempEnv, WAYSTONE_BG_BASH_SOCKET: socket},
          tools: {bg_bash: {approval_mode: 'approve'}, status: {approval_mode: 'approve'}},
        },
      },
    },
  });
  console.log(`Codex thread ${started.thread.id}; model ${started.model}`);
  const inventory = await connection.call('mcpServerStatus/list', {
    threadId: started.thread.id,
    serverName: 'bg_bash',
  });
  const mcp = inventory.data.find((entry) => entry.name === 'bg_bash');
  assert.ok(mcp && ['bg_bash', 'status'].every((tool) => Object.values(mcp.tools).some((entry) => entry.name === tool)),
    JSON.stringify({mcpServer: mcp?.name, toolsError: mcp?.toolsError, resourcesError: mcp?.resourcesError}));
  const first = await connection.call('turn/start', {
    threadId: started.thread.id,
    input: [{type: 'text', text: [
      'This is a user-requested integration test of the registered bg_bash MCP tool.',
      'Call bg_bash with command `/bin/bash ./short-fixture.sh` and check it returns SHORT_SANDBOX_OK.',
      'Then call bg_bash with command `/bin/bash ./long-fixture.sh` and yield_time_ms set to 0.',
      'When it returns status running, finish this turn immediately with exactly BACKGROUND_RUNNING.',
      'Use only the bg_bash MCP tool for those commands. Make no further calls once the receipt arrives.',
      'A subsequent bg_bash.completed tool output will start a separate turn.',
      'In that turn the only tool call should be status on the bg_bash MCP server, with only the callback job_id.',
      'Then reply with a single plain-text line in the form FAILED <exit_code> <last line of stderr>, using the values returned by status.',
    ].join(' ')}],
  });
  const parent = await waitFor('the initiating model turn to end', () => completed(first.turn.id));
  assert.equal(parent.params.turn.status, 'completed', 'the initiating turn must complete');
  const calls = mcpCalls(first.turn.id);
  assert.equal(calls.length, 2, 'the model must make two calls');
  const [shortCall, longCall] = calls;
  assert.equal(shortCall.tool, 'bg_bash');
  assert.equal(shortCall.args?.command, '/bin/bash ./short-fixture.sh');
  const inline = shortCall.result;
  assert.ok(inline.exit_code === 0 && inline.stdout.trim() === 'SHORT_SANDBOX_OK', JSON.stringify(inline));
  assert.equal(existsSync(join(run, 'forbidden.txt')), false, 'the read-only sandbox allowed a write');
  assert.equal(longCall.tool, 'bg_bash');
  assert.equal(longCall.args?.command, '/bin/bash ./long-fixture.sh');
  assert.equal(longCall.args?.yield_time_ms, 0);
  const receipt = longCall.result;
  assert.equal(receipt.status, 'running', JSON.stringify(receipt));
  assert.equal(typeof receipt.job_id, 'string');
  const jobDirectory = join(state, 'jobs', receipt.job_id);
  assert.equal(readJson(join(jobDirectory, 'owner.json')).threadId, started.thread.id);
  assert.equal(readJson(join(jobDirectory, 'result.json')), null);
  const parentAnswer = completedItems(first.turn.id, 'agentMessage').at(-1);
  assert.equal(parentAnswer?.params.item.text.trim(), 'BACKGROUND_RUNNING',
    'the parent model must acknowledge the running receipt');
  console.log(`Sandbox launch verified. Short command ${shortCall.elapsedMs} ms. Long receipt ${longCall.elapsedMs} ms. Parent turn ended.`);
  const releaseAt = Date.now();
  writeFileSync(join(run, 'release-long'), '');
  const callback = await waitFor('the worker callback to be accepted', () => {
    const result = readJson(join(jobDirectory, 'delivery.json'));
    if (!result || result.status === 'pending') return null;
    assert.equal(result.status, 'accepted', JSON.stringify(result));
    return result;
  }, 30);
  assert.notEqual(callback.turn_id, first.turn.id, 'callback must start a separate turn');
  const wake = await waitFor('the woken model turn to finish', () => completed(callback.turn_id), 60);
  assert.equal(wake.params.turn.status, 'completed');
  const wakeStart = events.find((event) => event.method === 'turn/started' && event.params?.turn?.id === callback.turn_id);
  assert.equal(wakeStart?.params.threadId, started.thread.id);
  const outputs = completedItems(callback.turn_id, 'functionCallOutput');
  assert.equal(outputs.length, 1, 'the callback must arrive once as a tool-output item');
  const rawNotice = outputs[0].params.item.output;
  const notice = typeof rawNotice === 'string' ? JSON.parse(rawNotice) : rawNotice;
  assert.equal(notice.status, 'completed');
  assert.equal(notice.job_id, receipt.job_id);
  assert.equal(notice.exit_code, failureCode);
  assert.match(notice.message, /\bstatus\b/);
  assert.equal(Object.hasOwn(notice, 'stdout'), false);
  assert.equal(Object.hasOwn(notice, 'stderr'), false);
  const noticeText = JSON.stringify(notice);
  for (const rawLog of [earlyLog, logLine, failureLine, token]) {
    assert.equal(noticeText.includes(rawLog), false, 'the callback must not carry raw logs');
  }
  const statusCalls = mcpCalls(callback.turn_id);
  assert.equal(statusCalls.length, 1, 'the callback turn must make one status call');
  assert.equal(completedItems(callback.turn_id, 'commandExecution').length, 0, 'the callback turn must not run commands');
  const [statusCall] = statusCalls;
  assert.equal(statusCall.tool, 'status');
  assert.deepEqual(statusCall.args, {job_id: receipt.job_id});
  const result = statusCall.result;
  assert.equal(result.status, 'completed');
  assert.equal(result.job_id, receipt.job_id);
  assert.equal(result.exit_code, failureCode);
  assert.equal(Buffer.byteLength(result.stderr), 8192);
  assert.equal(result.stderr.includes(earlyLog), false);
  assert.ok(result.stderr.endsWith(`${failureLine}\n`));
  assert.deepEqual(result.output_ranges.stderr, {
    total_bytes: totalStderrBytes, start: totalStderrBytes - 8192, end: totalStderrBytes,
  });
  const answer = completedItems(callback.turn_id, 'agentMessage').at(-1);
  assert.equal(answer?.params.item.text.trim(), `FAILED ${failureCode} ${failureLine}`,
    'the model must report the exit code and final failure line retrieved by status');
  assert.ok(parent.at <= releaseAt && releaseAt <= wakeStart.at);
  const summary = {
    threadId: started.thread.id,
    parentTurnId: first.turn.id,
    callbackTurnId: callback.turn_id,
    model: started.model,
    shortMs: shortCall.elapsedMs,
    receiptMs: longCall.elapsedMs,
    sandboxWriteDenied: configuredPermissions ? null : true,
    managed,
    parentCompletedAt: new Date(parent.at).toISOString(),
    commandReleasedAt: new Date(releaseAt).toISOString(),
    callbackTurnStartedAt: new Date(wakeStart.at).toISOString(),
    callbackTurnCompletedAt: new Date(wake.at).toISOString(),
    actualResult: token,
    exitCode: result.exit_code,
    failureLine,
    stderrRange: result.output_ranges.stderr,
    callbackNotice: notice,
  };
  writeFileSync(join(run, 'result.json'), JSON.stringify(summary, null, 2) + '\n');
  console.log(JSON.stringify(summary, null, 2));
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  clearTimeout(deadman);
  saveEvents();
  connection?.close();
  if (server) server.kill();
}
