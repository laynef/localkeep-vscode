const assert = require('node:assert/strict');
const { test, beforeEach } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

let picks, answers, calls, reports, warnings, errors, replies, command;
const folder = { name: 'Project', uri: { fsPath: '/project with spaces', scheme: 'file' } };
const workflow = { id: 'a'.repeat(32), digest: 'b'.repeat(64), goal: 'Improve greeting', status: 'planned', files: ['hello.txt'],
  steps: [{ title: 'Write greeting', command: ['python', 'change.py'], status: 'pending' }], review: [], undo_scope: 'Declared local files only.' };
const vscode = {
  workspace: {
    isTrusted: true, workspaceFolders: [folder], textDocuments: [],
    getWorkspaceFolder: () => folder,
    openTextDocument: async options => { reports.push(options.content); return options; },
  },
  window: {
    createOutputChannel: () => ({ clear() {}, appendLine: text => reports.push(text), show() {}, dispose() {} }),
    showWorkspaceFolderPick: async () => folder,
    showQuickPick: async items => { const selected = picks.shift(); return items.find(item => item.label === selected); },
    showInputBox: async () => '--literal goal; $(do-not-run)',
    withProgress: async (_options, fn) => fn(),
    showTextDocument: async () => {},
    showWarningMessage: async (...args) => { warnings.push(args); return answers.shift(); },
    showInformationMessage: async () => {},
    showErrorMessage: async value => { errors.push(value); },
  },
  commands: { registerCommand: (name, handler) => { assert.equal(name, 'lk.workflow'); command = handler; return { dispose() {} }; } },
  ProgressLocation: { Notification: 15 }, ViewColumn: { Beside: 2 },
};
const load = Module._load;
Module._load = function(request, parent, isMain) {
  if (request === 'vscode') return vscode;
  if (request === './lkClient' && parent.filename.endsWith('workflow.js')) return { findSageBinary: () => '/usr/local/bin/lk' };
  if (request === 'child_process' && parent.filename.endsWith('workflow.js')) return {
    execFile: (bin, args, options, done) => {
      calls.push({ bin, args, options });
      const response = replies.shift();
      if (!response) throw new Error('Unexpected command: ' + args.join(' '));
      done(response.exit ? new Error('step failed') : null, response.raw ?? JSON.stringify(response), response.stderr || '');
    },
  };
  return load.call(this, request, parent, isMain);
};
const { registerWorkflow, workflowArgs, runWorkflow, availableActions, formatWorkflow } = require('../out/workflow.js');
Module._load = load;

beforeEach(() => {
  picks = []; answers = []; calls = []; reports = []; warnings = []; errors = []; replies = [];
  vscode.workspace.isTrusted = true; vscode.workspace.workspaceFolders = [folder]; vscode.workspace.textDocuments = [];
  registerWorkflow({ subscriptions: [] });
});

function saved(status = 'planned') {
  picks.push('Open a saved plan', workflow.goal);
  replies.push({ ok: true, workflows: [{ ...workflow, digest: 'old-list-digest', status }] }, { ok: true, workflow: { ...workflow, status } });
}

test('VS Code and Cursor ship identical workflow behavior', () => {
  const counterpart = path.resolve(__dirname, '../../', path.basename(path.resolve(__dirname, '..')) === 'vscode' ? 'cursor' : 'vscode', 'src/workflow.ts');
  if (fs.existsSync(counterpart)) assert.equal(fs.readFileSync(path.resolve(__dirname, '../src/workflow.ts'), 'utf8'), fs.readFileSync(counterpart, 'utf8'));
});

test('all CLI arguments are literal values; approval requires the reviewed digest', () => {
  assert.deepEqual(workflowArgs('plan', folder.uri.fsPath, { goal: '--literal; $(touch file)' }),
    ['workflow', 'plan', '--workspace', folder.uri.fsPath, '--json', '--', '--literal; $(touch file)']);
  assert.throws(() => workflowArgs('approve', folder.uri.fsPath, { id: workflow.id }), /exact plan/);
});

test('plan creates a reviewable report without approving or executing', async () => {
  picks.push('Create a plan'); replies.push({ ok: true, workflow });
  await command();
  assert.deepEqual(calls.map(c => c.args[1]), ['plan']);
  assert.equal(calls[0].options.shell, false);
  assert.equal(calls[0].args.at(-1), '--literal goal; $(do-not-run)');
  assert.match(reports[0], /python/);
});

test('approval uses fresh reviewed digest and never automatically runs', async () => {
  saved(); picks.push('Approve this exact plan'); answers.push('Approve plan');
  replies.push({ ok: true, workflow: { ...workflow, status: 'approved' } });
  await command();
  assert.deepEqual(calls.map(c => c.args[1]), ['list', 'review', 'approve']);
  assert.ok(calls[2].args.includes(workflow.digest));
  assert.equal(warnings[0][1].modal, true);
  assert.match(warnings[0][1].detail, /\["python","change.py"\]/);
});

test('dismissing approval leaves the plan unapproved', async () => {
  saved(); picks.push('Approve this exact plan');
  await command();
  assert.deepEqual(calls.map(c => c.args[1]), ['list', 'review']);
});

test('untrusted or missing workspace never executes the CLI', async () => {
  vscode.workspace.isTrusted = false;
  await command();
  vscode.workspace.isTrusted = true; vscode.workspace.workspaceFolders = [];
  await command();
  assert.equal(calls.length, 0);
  assert.equal(warnings.length, 2);
});

test('unsaved editor changes block execution and undo', async () => {
  saved('approved'); picks.push('Run approved plan');
  vscode.workspace.textDocuments = [{ isDirty: true, uri: folder.uri }];
  await command();
  assert.deepEqual(calls.map(c => c.args[1]), ['list', 'review']);
  assert.match(warnings[0][0], /unsaved project edits/);
});

test('run, resume and undo invoke real CLI actions after state-specific confirmation', async () => {
  for (const [status, label, action] of [['approved', 'Run approved plan', 'run'], ['failed', 'Resume incomplete steps', 'resume'], ['review', 'Undo checkpointed file changes', 'undo']]) {
    calls.length = 0; saved(status); picks.push(label); answers.push('Continue');
    replies.push({ ok: true, workflow: { ...workflow, status: action === 'undo' ? 'undone' : 'review' } });
    await command();
    assert.deepEqual(calls.map(c => c.args[1]), ['list', 'review', action]);
  }
});

test('changed files remove unsafe resume/undo choices and no plan can run before approval', () => {
  assert.ok(!availableActions(workflow).some(a => a.action === 'run'));
  assert.deepEqual(availableActions({ ...workflow, status: 'failed', workspace_changed_since_run: true }).map(a => a.action), ['review']);
});

test('failed-step reports survive a nonzero exit, malformed JSON and refused actions fail visibly', async () => {
  replies.push({ ok: true, workflow: { ...workflow, status: 'failed' }, exit: 1 });
  assert.equal((await runWorkflow('run', folder.uri.fsPath, { id: workflow.id })).workflow.status, 'failed');
  replies.push({ raw: 'unknown command workflow', stderr: 'Upgrade needed' });
  await assert.rejects(runWorkflow('list', folder.uri.fsPath), /Update the CLI/);
  replies.push({ ok: false, error: 'Files changed; preserving later edits.' });
  await assert.rejects(runWorkflow('undo', folder.uri.fsPath, { id: workflow.id }), /preserving later edits/);
});

test('review displays actual output, file diffs and checkpoint limitations', () => {
  const text = formatWorkflow({ ...workflow, files: [], steps: [{ ...workflow.steps[0], returncode: 0, output: 'Verified', output_truncated: true }],
    review: [{ path: 'hello.txt', diff: '-old\n+new', truncated: true }] });
  assert.match(text, /Verified/); assert.match(text, /\+new/);
  assert.match(text, /None — file changes cannot be undone here/);
  assert.match(text, /Diff preview shortened/);
});
