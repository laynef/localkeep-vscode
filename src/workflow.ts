// Kept identical in the Cursor package; the workflow tests enforce parity.
import * as vscode from 'vscode';
import * as cp from 'child_process';
import { findSageBinary } from './lkClient';

export type WorkflowAction = 'plan' | 'list' | 'approve' | 'run' | 'review' | 'resume' | 'undo';
interface Summary { id: string; goal: string; status: string; digest: string }
export interface Workflow extends Summary {
  files: string[];
  steps: { title: string; command: string[]; status: string; output?: string; returncode?: number; output_truncated?: boolean }[];
  review?: { path: string; diff: string; truncated?: boolean }[];
  workspace_changed_since_run?: boolean;
  undo_scope: string;
}
export interface WorkflowResult { ok: boolean; workflow?: Workflow; workflows?: Summary[]; error?: string }

export function workflowArgs(action: WorkflowAction, cwd: string, payload: Record<string, string> = {}): string[] {
  if (!['plan', 'list', 'approve', 'run', 'review', 'resume', 'undo'].includes(action)) throw new Error('Unknown workflow action.');
  const args = ['workflow', action, '--workspace', cwd, '--json'];
  if (action === 'approve') {
    if (!payload.digest) throw new Error('Review the exact plan before approving it.');
    args.push('--digest', payload.digest);
  }
  if (action !== 'list') {
    const value = action === 'plan' ? payload.goal : payload.id;
    if (!value?.trim()) throw new Error(action === 'plan' ? 'Enter a goal.' : 'Choose a saved plan.');
    // End option parsing so even a goal starting with '-' stays literal data.
    args.push('--', value);
  }
  return args;
}

export async function runWorkflow(action: WorkflowAction, cwd: string, payload: Record<string, string> = {}): Promise<WorkflowResult> {
  const args = workflowArgs(action, cwd, payload);
  const bin = findSageBinary();
  return new Promise((resolve, reject) => {
    // Separate stderr: provider progress must never corrupt the JSON report.
    cp.execFile(bin, args, { cwd, shell: false, windowsHide: true, maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, NO_COLOR: '1', TERM: 'dumb' } }, (error, stdout, stderr) => {
      let result: WorkflowResult;
      try { result = JSON.parse(stdout); }
      catch {
        reject(new Error(`Workflow could not finish. Update the CLI with pip install --upgrade local-keep-ai-cli.\n${stderr || error?.message || 'The CLI returned an unreadable report.'}`));
        return;
      }
      if (!result?.ok) { reject(new Error(result?.error || 'The workflow action was refused.')); return; }
      // Failed steps deliberately exit nonzero but still return a full report.
      if (error && !result.workflow) { reject(error); return; }
      resolve(result);
    });
  });
}

export function formatWorkflow(workflow: Workflow): string {
  const lines = [workflow.goal, `Status: ${workflow.status}`, `Plan: ${workflow.id}`, `Revision: ${workflow.digest}`, '',
    'Commands run with your device permissions. Review every argument before approval.',
    'Only declared files have an undo checkpoint. External effects cannot be undone.',
    `Checkpoint files: ${workflow.files.join(', ') || 'None — file changes cannot be undone here.'}`, ''];
  workflow.steps.forEach((step, index) => {
    lines.push(`${index + 1}. ${step.title} [${step.status}]`, JSON.stringify(step.command));
    if (step.returncode != null) lines.push(`Exit code: ${step.returncode}`);
    if (step.output) lines.push(step.output);
    if (step.output_truncated) lines.push('[Output preview shortened]');
    lines.push('');
  });
  workflow.review?.forEach(change => {
    lines.push(`Changed: ${change.path}`, change.diff || 'File metadata changed.');
    if (change.truncated) lines.push('[Diff preview shortened; inspect the file locally]');
    lines.push('');
  });
  if (workflow.workspace_changed_since_run) lines.push('Later file edits detected. Resume and undo will refuse to overwrite them.');
  lines.push(`Undo scope: ${workflow.undo_scope}`);
  return lines.join('\n');
}

export function availableActions(workflow: Workflow): { label: string; action: WorkflowAction }[] {
  const actions: { label: string; action: WorkflowAction }[] = [{ label: 'Refresh review', action: 'review' }];
  if (workflow.status === 'planned') actions.push({ label: 'Approve this exact plan', action: 'approve' });
  if (workflow.status === 'approved') actions.push({ label: 'Run approved plan', action: 'run' });
  if (!workflow.workspace_changed_since_run) {
    if (['failed', 'interrupted'].includes(workflow.status)) actions.push({ label: 'Resume incomplete steps', action: 'resume' });
    if (workflow.files.length && ['review', 'failed', 'interrupted'].includes(workflow.status)) actions.push({ label: 'Undo checkpointed file changes', action: 'undo' });
  }
  return actions;
}

/** One command palette entry, using the same persisted CLI workflow on disk. */
export function registerWorkflow(ctx: vscode.ExtensionContext) {
  const report = vscode.window.createOutputChannel('Local Keep AI Workflow');
  ctx.subscriptions.push(report);
  const showReport = (workflow: Workflow) => {
    report.clear();
    report.appendLine(formatWorkflow(workflow));
    report.show(true);
  };
  ctx.subscriptions.push(vscode.commands.registerCommand('lk.workflow', async () => {
    try {
      if (!vscode.workspace.isTrusted) {
        await vscode.window.showWarningMessage('Trust this workspace before running Local Keep AI workflows.');
        return;
      }
      const folders = vscode.workspace.workspaceFolders;
      if (!folders?.length) { await vscode.window.showWarningMessage('Open a project folder to use workflows.'); return; }
      const folder = folders.length === 1 ? folders[0] : await vscode.window.showWorkspaceFolderPick({ placeHolder: 'Choose the folder for this workflow' });
      if (!folder) return;
      const cwd = folder.uri.fsPath;
      const execute = (action: WorkflowAction, payload: Record<string, string> = {}) => vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `Local Keep AI: ${action}`, cancellable: false },
        () => runWorkflow(action, cwd, payload),
      );
      const entry = await vscode.window.showQuickPick([
        { label: 'Create a plan', action: 'plan' }, { label: 'Open a saved plan', action: 'list' },
      ], { placeHolder: 'Plan, approve, run, review, resume or undo' });
      if (!entry) return;
      if (entry.action === 'plan') {
        const goal = await vscode.window.showInputBox({ prompt: 'What should change? Planning does not execute commands.', ignoreFocusOut: true });
        if (!goal?.trim()) return;
        const created = await execute('plan', { goal });
        if (!created.workflow) throw new Error('The CLI did not return a plan.');
        await showReport(created.workflow);
        await vscode.window.showInformationMessage('Plan saved. Review its commands, then open Workflow again to approve it.');
        return;
      }
      const saved = await execute('list');
      if (!saved.workflows?.length) { await vscode.window.showInformationMessage('No saved plans in this folder. Create a plan first.'); return; }
      const selected = await vscode.window.showQuickPick(saved.workflows.map(w => ({ label: w.goal, description: w.status, detail: w.id, id: w.id })),
        { placeHolder: 'Choose a saved plan' });
      if (!selected) return;
      const reviewed = await execute('review', { id: selected.id });
      const workflow = reviewed.workflow;
      if (!workflow) throw new Error('The CLI did not return the saved plan.');
      await showReport(workflow);
      const chosen = await vscode.window.showQuickPick(availableActions(workflow), { placeHolder: 'Review the report, then choose your next action' });
      if (!chosen) return;
      const action = chosen.action;
      if (['run', 'resume', 'undo'].includes(action) && vscode.workspace.textDocuments.some(document =>
        document.isDirty && vscode.workspace.getWorkspaceFolder(document.uri)?.uri.fsPath === cwd)) {
        await vscode.window.showWarningMessage('Save or discard unsaved project edits before running, resuming or undoing a workflow.');
        return;
      }
      if (action === 'approve') {
        const answer = await vscode.window.showWarningMessage('Approve these exact commands?', {
          modal: true, detail: formatWorkflow(workflow),
        }, 'Approve plan');
        if (answer !== 'Approve plan') return;
      } else if (action === 'undo' || action === 'resume') {
        const detail = action === 'undo'
          ? 'Restore only the declared checkpoint files. Later edits are protected; external changes are not reversed.'
          : 'Retry the failed or interrupted command, then continue. External effects from that command may happen again.';
        const answer = await vscode.window.showWarningMessage(chosen.label, { modal: true, detail }, 'Continue');
        if (answer !== 'Continue') return;
      }
      const result = await execute(action, { id: workflow.id, ...(action === 'approve' ? { digest: workflow.digest } : {}) });
      if (!result.workflow) throw new Error('The CLI did not return a workflow report.');
      await showReport(result.workflow);
      if (action === 'approve') await vscode.window.showInformationMessage('Approved. Open Workflow and choose Run approved plan when ready.');
    } catch (error) {
      await vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
    }
  }));
}
