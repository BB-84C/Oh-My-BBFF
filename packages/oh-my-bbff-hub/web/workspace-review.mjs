const bounded=value=>typeof value==='string'?value.replace(/[\x00-\x1f\x7f]/g,' ').trim().slice(0,220):'';
const code=value=>typeof value==='string'&&/^[A-Z][A-Z0-9_]{1,63}$/.test(value)?value:null;
const actions={
  STALE_REVISION:'Reload the workspace list and review again.',
  ACTION_PENDING:'Wait for the current action to finish, then review again.',
  WORKSPACE_KEEP_REQUIRED:'Choose Keep this setup before moving to a new profile.',
  WORKSPACE_MOVE_REPAIR_REQUIRED:'Resolve the held move in Hub recovery before reviewing another move.',
  WORKSPACE_STORAGE_ROOT_UNVERIFIED:'Verify the named profile’s isolated storage in Hub.',
  WORKSPACE_STORAGE_FILE_UNVERIFIED:'Verify the named native storage file before retrying.',
  WORKSPACE_MOVE_UNVERIFIED:'Check both profiles’ storage and review again.',
  WORKSPACE_REVIEW_UNREACHABLE:'Check that Hub is reachable and try the review again.',
  WORKSPACE_REVIEW_RESPONSE_INVALID:'Reload Hub and try the review again.'
};
export function workspaceReviewIssue(issue,fallback='WORKSPACE_MOVE_UNVERIFIED'){
  const key=code(issue?.code)??fallback, supplied=bounded(issue?.reason??issue?.message), detail=supplied!==key?supplied:'';
  const action=actions[key];
  return `${key}: ${[detail,action&&!detail.includes(action)?action:''].filter(Boolean).join(' ')||'Check Hub status and review again.'}`;
}
export function isWorkspaceReview(plan){
  if(!plan||typeof plan.path!=='string'||!plan.path||!Array.isArray(plan.blockers))return false;
  return plan.canApply===true?typeof plan.planId==='string'&&!!plan.planId&&plan.blockers.length===0:
    plan.canApply===false&&plan.planId===null&&plan.blockers.length>0;
}
