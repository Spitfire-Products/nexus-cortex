import React from 'react';
import { render } from 'ink';
import { ApprovalDialog } from '../ink-ui/components/ApprovalDialog.js';
import type { PendingApproval } from '../ink-ui/hooks/useReactApprovalHandler.js';
import { wakeStdinForInk } from './inkStdin.js';

export type ApprovalResult = 'approve' | 'deny' | 'yolo';

interface ApprovalDialogAppProps {
  request: { toolName: string; toolInput: any; reason: string; personReason?: string; tier?: 'whitelist' | 'graylist' | 'blacklist'; autoApproveOn?: boolean; timestamp: Date };
  onComplete: (result: ApprovalResult) => void;
}

const ApprovalDialogApp: React.FC<ApprovalDialogAppProps> = ({
  request,
  onComplete,
}) => {
  const pendingApproval: PendingApproval = {
    request,
    resolve: () => {},
  };

  return (
    <ApprovalDialog
      pendingApproval={pendingApproval}
      onApprove={() => onComplete('approve')}
      onDeny={() => onComplete('deny')}
      onApproveAndYolo={() => onComplete('yolo')}
    />
  );
};

export async function showApprovalDialog(
  request: { toolName: string; toolInput: any; reason: string; personReason?: string; tier?: 'whitelist' | 'graylist' | 'blacklist'; autoApproveOn?: boolean; timestamp: Date }
): Promise<ApprovalResult> {
  return new Promise((resolve) => {
    const { unmount, clear, waitUntilExit } = render(
      <ApprovalDialogApp
        request={request}
        onComplete={(result) => {
          clear();
          unmount();
          resolve(result);
        }}
      />,
      // Ctrl+C must reach the dialog (the key policy answers it: deny). With Ink's default it tore the dialog down with no answer, and the
      // turn waited on a promise nobody would resolve.
      { exitOnCtrlC: false },
    );
    wakeStdinForInk();   // restart a stopped stdin handle (ui/inkStdin.ts)

    // However the Ink app ends without an answer (error, forced exit), the answer is no.
    const noAnswer = () => { clear(); unmount(); resolve('deny'); };
    waitUntilExit().then(noAnswer, noAnswer);
  });
}
