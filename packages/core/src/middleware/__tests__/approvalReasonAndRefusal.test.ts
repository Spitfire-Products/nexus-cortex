/**
 * Item 2 (the dialog's Reason is for the PERSON) and the refusal flag the orchestrator words its tool result from.
 * The model-facing reason stays whole in the tool result; the dialog gets one short sentence.
 */
import { describe, it, expect, vi } from 'vitest';
import { PermissionsMiddleware } from '../PermissionsMiddleware.js';
import { WorkspaceBoundaryPolicy } from '../permissions/WorkspaceBoundaryPolicy.js';
import { DenyAllHandler } from '../permissions/DenyAllHandler.js';
import { CLIApprovalHandler } from '../permissions/CLIApprovalHandler.js';
import { AutoApproveHandler } from '../permissions/AutoApproveHandler.js';
import { describeApproval, personFacingReason } from '../../commands/approvalPresentation.js';
import type { ApprovalHandler, MiddlewareContext } from '../contracts/MiddlewareContracts.js';

const ctx = { sessionId: 's', conversationId: 'c', turnNumber: 1, modelId: 'm', config: {} as any, approvalMode: { autoApproveActions: false } } as unknown as MiddlewareContext;
const ROOT = '/work/proj';
const OUTSIDE = '/work/probe42f.txt';

async function ask(handler: ApprovalHandler) {
  const mw = new PermissionsMiddleware({ policies: [new WorkspaceBoundaryPolicy([ROOT])], approvalHandler: handler });
  const d = await mw.checkPermission('Write', { file_path: OUTSIDE, content: 'x' }, ctx);
  await mw.close();
  return d;
}

describe('boundary reason split at the source', () => {
  it('the policy supplies a short person sentence next to the model-facing block', async () => {
    const d: any = await new WorkspaceBoundaryPolicy([ROOT]).evaluate({ toolName: 'Write', toolInput: { file_path: OUTSIDE }, sessionId: 's', timestamp: new Date() } as any);
    expect(d.allowed).toBe(false);
    expect(d.personReason).toBe(`${OUTSIDE} is outside ${ROOT}`);
    expect(d.personReason).not.toContain('\n');
    expect(d.reason).toMatch(/Before retrying/);          // the model still gets its guidance
    expect(d.reason.split('\n').length).toBeGreaterThan(1);
  });
  it('the approval request carries both; the dialog text is the short one', async () => {
    const handler: ApprovalHandler = { requestApproval: vi.fn().mockResolvedValue(true) };
    await ask(handler);
    const req = (handler.requestApproval as any).mock.calls[0][0];
    expect(req.personReason).toBe(`${OUTSIDE} is outside ${ROOT}`);
    expect(req.reason).toMatch(/Before retrying/);
    const shown = describeApproval(req).reason;
    expect(shown).toBe(`${OUTSIDE} is outside ${ROOT}`);
    expect(shown).not.toMatch(/Before retrying|--add-dir|--yolo|Do NOT/);
  });
  it('safety net: a tool that sends only a long block still shows one capped first line', () => {
    const block = 'PERMISSION REQUIRED: "x" is OUTSIDE the project.\nBefore retrying: tell the user ...\n--add-dir ... --yolo ... Do NOT keep retrying';
    expect(personFacingReason(block)).toBe('"x" is OUTSIDE the project.');
    expect(personFacingReason('a'.repeat(900)).length).toBeLessThanOrEqual(400);
    expect(personFacingReason('', 'short one')).toBe('short one');
    expect(personFacingReason(undefined)).toBe('');
  });
  it('every other policy reason is already one line (checked here for the ones the dialog sees most)', async () => {
    const { mcpWriteToolReason } = await import('../permissions/mcpWriteTools.js');
    expect(mcpWriteToolReason('nexus-ontology__data_connect')).not.toContain('\n');
    expect(mcpWriteToolReason('nexus-librarian__corpus_add')).not.toContain('\n');
  });
});

describe('refusedByPerson is set only when a person was asked and said no', () => {
  it('an interactive handler answering false -> refusedByPerson', async () => {
    const d: any = await ask({ requestApproval: vi.fn().mockResolvedValue(false) });
    expect(d.allowed).toBe(false);
    expect(d.refusedByPerson).toBe(true);
    expect(d.personReason).toBe(`${OUTSIDE} is outside ${ROOT}`);
  });
  it('answering { approved: false } is a refusal too', async () => {
    const d: any = await ask({ requestApproval: vi.fn().mockResolvedValue({ approved: false }) });
    expect(d.refusedByPerson).toBe(true);
  });
  it('an approval is allowed and carries no flag', async () => {
    const d: any = await ask({ requestApproval: vi.fn().mockResolvedValue(true) });
    expect(d.allowed).toBe(true);
    expect(d.refusedByPerson).toBeUndefined();
  });
  it('DenyAllHandler (nobody is asked) is a policy denial, not a refusal', async () => {
    const d: any = await ask(new DenyAllHandler({ enableLogging: false }));
    expect(d.allowed).toBe(false);
    expect(d.refusedByPerson).toBeUndefined();
  });
  it('a handler that throws (abort, error) is not a refusal', async () => {
    const d: any = await ask({ requestApproval: vi.fn().mockRejectedValue(new Error('Aborted')) });
    expect(d.allowed).toBe(false);
    expect(d.refusedByPerson).toBeUndefined();
  });
  it('no handler: denied, not a refusal', async () => {
    const mw = new PermissionsMiddleware({ policies: [new WorkspaceBoundaryPolicy([ROOT])] });
    const d: any = await mw.checkPermission('Write', { file_path: OUTSIDE, content: 'x' }, ctx);
    expect(d.allowed).toBe(false);
    expect(d.refusedByPerson).toBeUndefined();
    await mw.close();
  });
  it('the CLI handler without a terminal reports neverAsks; the auto-approver is automatic', () => {
    const was = process.stdin.isTTY;
    try {
      (process.stdin as any).isTTY = false;
      expect(new CLIApprovalHandler().neverAsks).toBe(true);
      (process.stdin as any).isTTY = true;
      expect(new CLIApprovalHandler().neverAsks).toBe(false);
    } finally { (process.stdin as any).isTTY = was; }
    expect(new AutoApproveHandler({ enableLogging: false }).isAutomatic).toBe(true);
    expect(new DenyAllHandler({ enableLogging: false }).neverAsks).toBe(true);
  });
});
