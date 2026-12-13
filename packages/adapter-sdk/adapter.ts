import type { AgentStatus, Outcome, SendJob } from '../shared/contracts.ts';

export interface DesktopAdapter {
  readonly status: AgentStatus | null;
  execute(job: SendJob, reconcile: boolean): Promise<Outcome>;
}
