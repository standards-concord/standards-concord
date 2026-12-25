import { rejectionText, tallyText, type ChangeRequestDetail } from '@concord/shared';
import { formatDate, roleLabel } from './format';
import { standingObjections } from './objections';

/** Read a closed request's decision from its history, using recorded sign-offs when available. */
export function changeOutcome(cr: ChangeRequestDetail, name: (id?: string) => string | undefined): string | undefined {
  if (!['merged', 'released', 'rejected', 'withdrawn'].includes(cr.status)) return undefined;
  const merged = cr.status === 'merged' || cr.status === 'released';
  const event = [...cr.timeline].reverse().find((e) => e.type === 'status' && (merged ? /^merged\b/.test(e.message) : cr.status === 'withdrawn' ? /withdrew|withdrawn/.test(e.message) : /^rejected\b/.test(e.message)));
  const at = event?.at ?? cr.statusSince;
  const date = formatDate(at);
  const who = (id?: string) => name(id) ?? 'a former member';
  if (cr.closedWith) return `Closed with an answer by ${who(cr.closedWith.by)} on ${formatDate(cr.closedWith.at)}.`;
  if (cr.status === 'withdrawn') return `Withdrawn${event?.actorId ? ` by ${who(event.actorId)}` : ''} on ${date}.`;

  // Whether it was a veto is in the recorded decision. Today's roles only stand in for a record without one:
  // an objector given a veto role after a vote failed did not veto it.
  const vetoed = event ? event.message.includes('vetoed') : cr.governance.vetoedBy.length > 0;
  if (!merged && vetoed) {
    // Likewise the veto is the objection of someone who held a veto role when they made it. The evaluator's
    // list (which knows rounds and autopilot) picks among those; reviews saved without roles fall back to it.
    const objections = cr.reviews.filter((r) => r.decision === 'object');
    const held = objections.filter((r) => r.roles?.some((role) => cr.governance.rule.vetoRoles.includes(role)));
    const veto = held.find((r) => cr.governance.vetoedBy.includes(r.userId)) ?? held.at(-1) ?? objections.find((r) => cr.governance.vetoedBy.includes(r.userId));
    if (veto) {
      const role = veto.roles?.find((r) => cr.governance.rule.vetoRoles.includes(r));
      const label = role ? roleLabel(role).toLowerCase() : undefined;
      const reason = veto.comment?.trim().replace(/\s+/g, ' ');
      return `Rejected by ${who(veto.userId)} (${label ? `${label} ` : ''}veto) on ${date}${reason ? `: “${reason.length > 300 ? `${reason.slice(0, 299).trimEnd()}…` : reason}”` : '.'}`;
    }
    return `Rejected on ${date} after a veto.`;
  }
  const tally = tallyText(cr.governance);
  // Only the record kept at the decision says why; an older one has the tally alone, worked out from today's rules.
  if (!merged) return tally ? `Rejected by vote on ${date}: ${rejectionText(cr.governance)}` : `Rejected on ${date}.`;
  const list = new Intl.ListFormat('en-GB', { style: 'long', type: 'conjunction' });
  // Said here too, or the record reads as if everyone agreed.
  const objectors = standingObjections(cr).map((r) => who(r.userId));
  const over = objectors.length ? ` ${objectors.length === 1 ? 'An objection' : 'Objections'} from ${list.format(objectors)} still stood.` : '';
  if (cr.approvedAs?.voted && tally) return `Merged on ${date} after a vote: ${tally}.${over}`;
  // Older server records fall back to live evaluation; older device copies may have neither field.
  const signoffs = cr.approvedAs?.approvers?.map((a) => a.name ?? who(a.userId)) ?? (cr.governance.approvedBy ?? []).map(who);
  const signedBy = list.format(signoffs);
  return `Merged on ${date}${signoffs.length ? ` after sign-off from ${signedBy}` : ''}.${over}`;
}

/** Whether that sentence rests on today's policy and members, because the change was decided before Concord kept a record. */
export function outcomeIsRecomputed(cr: ChangeRequestDetail): boolean {
  if (cr.approvalSource !== 'current-policy' || cr.status === 'withdrawn') return false;
  if (cr.status === 'rejected') return !!cr.governance.vote && !cr.timeline.some((e) => e.type === 'status' && e.message.startsWith('rejected') && e.message.includes('vetoed'));
  return cr.approvedAs?.voted ? !!cr.governance.vote : !cr.approvedAs?.approvers;
}
