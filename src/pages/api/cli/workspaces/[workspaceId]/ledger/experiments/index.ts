import type { NextApiRequest, NextApiResponse } from 'next';
import { authorizeLedgerRead, authorizeOwnWorkspaceMutation } from '@/lib/cli-utils';
import { parseExperimentInput } from '@/lib/ledger';
import { answerLedgerError, methodNotAllowed } from '@/lib/ledger-http';
import { getLedgerStore } from '@/lib/ledger-store';
import { getWorkspaceById } from '@/lib/workspace-store';
import type { ILedgerExperimentsResponse } from '@/types/ledger';

const handler = async (req: NextApiRequest, res: NextApiResponse) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'GET' && req.method !== 'POST') return methodNotAllowed(res, 'GET, POST');
  const workspaceId = req.query.workspaceId as string;
  // The list keeps the host credential's read: an unattended reader with no tab reads it today.
  const allowed = req.method === 'GET'
    ? await authorizeLedgerRead(req, res, workspaceId, { hostCredential: 'allow' })
    : (await authorizeOwnWorkspaceMutation(req, res, workspaceId, 'An experiment')) !== null;
  if (!allowed) return;
  if (!(await getWorkspaceById(workspaceId))) return res.status(404).json({ error: 'Workspace not found', code: 'not-found' });
  try {
    if (req.method === 'POST') {
      const experiment = getLedgerStore().openExperiment(workspaceId, parseExperimentInput(req.body), Date.now());
      return res.status(201).json({ experiment });
    }
    const body: ILedgerExperimentsResponse = { workspaceId, experiments: getLedgerStore().experiments(workspaceId) };
    return res.status(200).json(body);
  } catch (error) {
    return answerLedgerError(res, error);
  }
};

export default handler;
