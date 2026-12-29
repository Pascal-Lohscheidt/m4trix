import type { ComponentType } from 'react';
import { ApprovalTwoRuns } from './approval-two-runs';
import { CrashRecovery } from './crash-recovery';
import { FoldAndView } from './fold-and-view';
import type { FigureName } from './manifest';
import { NetworkAnatomy } from './network-anatomy';
import { RequestFlow } from './request-flow';
import { ToolLoop } from './tool-loop';
import { WhenBusy } from './when-busy';

/** What a figure draws. Render it in a `Frame` of the size that its entry in `figures` has. */
export const figureComponents: Record<FigureName, ComponentType> = {
  'network-anatomy': NetworkAnatomy,
  'request-flow': RequestFlow,
  'tool-loop': ToolLoop,
  'when-busy': WhenBusy,
  'approval-two-runs': ApprovalTwoRuns,
  'crash-recovery': CrashRecovery,
  'fold-and-view': FoldAndView,
};
