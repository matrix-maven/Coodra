import type { AuthoringWindowUsage } from '@coodra/db';
import Link from 'next/link';

import { fmtRelative } from '@/lib/format';
import { getRunCheckpointDiagnostics } from '@/lib/queries/checkpoints';
import { fmtCostMicros, fmtInt } from '@/lib/telemetry-format';

/**
 * Capture and checkpoint diagnostics for one Run (COOD-117). Shows what Coodra captured and what the
 * checkpoint coordinator did, from canonical storage. Coverage means the cited evidence was presented and
 * referenced by a validated pack, not that the pack is accurate. Hidden on stores without checkpoint support
 * and on Runs with no lifecycle evidence at all.
 */
export async function RunCheckpointPanel({ runId }: { runId: string }) {
  const d = await getRunCheckpointDiagnostics(runId);
  if (d === null || !d.supported) return null;
  if (d.capture.evidence === 0 && d.snapshots.length === 0 && d.queue.pending === 0 && d.queue.dead === 0) return null;

  const box: React.CSSProperties = {
    borderTop: '1px solid var(--rule)',
    borderBottom: '1px solid var(--rule)',
    marginBottom: 32,
    padding: '14px 0',
  };
  const notCaptured = (s: Record<string, number>) => (s.omitted ?? 0) + (s.unavailable ?? 0);
  const covered = d.snapshots.filter((s) => s.status === 'covered').length;
  const bypassed = d.snapshots.filter((s) => s.status === 'bypassed').length;
  const open = d.snapshots.filter((s) => s.status === 'issued' && s.stillUncovered > 0).length;

  return (
    <div style={box} data-testid="run-checkpoint-panel">
      <div className="stat__label">Capture and checkpoints</div>
      <div
        style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 16, marginTop: 10 }}
      >
        <div>
          <div className="stat__num">{d.capture.evidence}</div>
          <div className="stat__delta">
            evidence events · {d.capture.execution.succeeded} succeeded · {d.capture.execution.failed} failed ·{' '}
            {d.capture.execution.unknown} outcome unknown
          </div>
        </div>
        <div>
          <div className="stat__num">{notCaptured(d.capture.outputStates)}</div>
          <div className="stat__delta">
            results not captured · {d.capture.outputStates.truncated} truncated · {d.capture.outputStates.redacted}{' '}
            redacted · {d.capture.excluded} excluded
          </div>
        </div>
        <div>
          <div className="stat__num">{d.queue.pending}</div>
          <div className={d.queue.dead > 0 ? 'stat__delta stat__delta--down' : 'stat__delta'}>
            writes queued · {d.queue.dead} dead-lettered
          </div>
        </div>
        <div>
          <div className="stat__num">{d.coverage.uncovered}</div>
          <div className={d.coverage.uncoveredMeaningful ? 'stat__delta stat__delta--down' : 'stat__delta'}>
            events not covered by a checkpoint
            {d.coverage.uncoveredMeaningful ? ' · includes successful edits' : ''}
          </div>
        </div>
        <div>
          <div className="stat__num">{covered}</div>
          <div className={bypassed + open > 0 ? 'stat__delta stat__delta--down' : 'stat__delta'}>
            checkpoints covered · {d.stopRequests} Stop request(s) · {bypassed} bypassed · {open} open
          </div>
        </div>
      </div>

      {d.snapshots.length > 0 ? (
        <table className="tbl" style={{ marginTop: 14 }}>
          <thead>
            <tr>
              <th style={{ textAlign: 'left' }}>Snapshot</th>
              <th style={{ textAlign: 'left' }}>Status</th>
              <th style={{ textAlign: 'right' }}>Events</th>
              <th style={{ textAlign: 'right' }}>Requests</th>
              <th style={{ textAlign: 'left' }}>Context Pack</th>
              <th style={{ textAlign: 'left' }}>Authoring window (telemetry)</th>
              <th style={{ textAlign: 'left' }}>Issued</th>
            </tr>
          </thead>
          <tbody>
            {d.snapshots.map((s) => (
              <tr key={s.id}>
                <td className="mono" title={s.id}>
                  {s.id.slice(0, 13)}
                </td>
                <td>
                  {s.status === 'issued' && s.stillUncovered === 0 ? 'superseded' : s.status}
                  {s.authoredElsewhere ? ' · saved by another Run' : ''}
                  {s.pendingAtIssue + s.deadAtIssue + s.remainingAtIssue > 0
                    ? ` · at issue: ${s.pendingAtIssue} queued, ${s.deadAtIssue} dead, ${s.remainingAtIssue} beyond bound`
                    : ''}
                </td>
                <td style={{ textAlign: 'right' }}>
                  {s.evidenceCount}
                  {s.stillUncovered > 0 && s.status !== 'covered' ? ` (${s.stillUncovered} uncovered)` : ''}
                </td>
                <td style={{ textAlign: 'right' }}>{s.requests}</td>
                <td>
                  {s.contextPackId !== null ? (
                    <Link href={`/context-packs/${encodeURIComponent(s.contextPackId)}`}>
                      {s.contextPackTitle ?? s.contextPackId.slice(0, 11)}
                    </Link>
                  ) : (
                    <span className="muted">none</span>
                  )}
                </td>
                <td>{usageLabel(s.status, s.authoringUsage)}</td>
                <td>{fmtRelative(s.createdAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
      <p className="muted" style={{ margin: '10px 0 0', fontSize: 12 }}>
        Covered means a saved Context Pack cited this exact evidence and passed readback validation. It does not judge
        the recap's accuracy. Bypassed evidence stays uncovered and can be resumed with checkpoint_snapshot. Authoring
        window usage is native telemetry observed between snapshot issue and coverage in the authoring session; it can
        include other activity in that session, and cost is the harness's estimate, not billing.
      </p>
    </div>
  );
}

function usageLabel(status: string, u: AuthoringWindowUsage | null): string {
  if (status !== 'covered') return '—';
  if (u === null || !u.observed) return 'no telemetry for this window';
  const cost =
    u.estimatedCostUsdMicros === null
      ? 'cost not reported'
      : `est. ${fmtCostMicros(u.estimatedCostUsdMicros)}${u.requestsWithoutCost > 0 ? ` (+${u.requestsWithoutCost} unpriced)` : ''}`;
  const extras = [
    u.retriedRequests > 0 ? `${u.retriedRequests} retried` : '',
    u.apiErrors > 0 ? `${u.apiErrors} API error(s)` : '',
    u.subagentRequests > 0 ? `${u.subagentRequests} by subagents` : '',
  ].filter((x) => x !== '');
  return `${u.modelRequests} request(s) · ${fmtInt(u.inputTokens)} in / ${fmtInt(u.outputTokens)} out · ${cost}${
    u.models.length > 0 ? ` · ${u.models.join(', ')}` : ''
  }${extras.length > 0 ? ` · ${extras.join(' · ')}` : ''}`;
}
