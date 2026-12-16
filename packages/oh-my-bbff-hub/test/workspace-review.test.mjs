import test from 'node:test';
import assert from 'node:assert/strict';
import {isWorkspaceReview,workspaceReviewIssue} from '../web/workspace-review.mjs';

test('workspace review accepts a refusal without a plan and exposes the bounded reason',()=>{
  const blocker={code:'WORKSPACE_STORAGE_MISSING',reason:'Missing schedule.json in SampleProfile’s native storage. Verify that profile’s storage before retrying.'};
  const refused={planId:null,canApply:false,path:'D:/fixture/sample-workspace',blockers:[blocker]};
  assert(isWorkspaceReview(refused));assert(!isWorkspaceReview({...refused,canApply:true}));
  assert(!isWorkspaceReview({...refused,planId:'not-applicable'}));
  assert(isWorkspaceReview({...refused,canApply:true,planId:'reviewed',blockers:[]}));
  assert.equal(workspaceReviewIssue(blocker),`WORKSPACE_STORAGE_MISSING: ${blocker.reason}`);
  const stale={code:'STALE_PLAN',reason:'Workspace ownership changed. Review the move again.'};
  assert.equal(workspaceReviewIssue(stale),`STALE_PLAN: ${stale.reason}`);
  assert.match(workspaceReviewIssue({code:'STALE_REVISION',message:'Workspace ownership changed.'}),/^STALE_REVISION: Workspace ownership changed.*Reload/);
  assert(workspaceReviewIssue({code:'UNKNOWN_REASON',reason:'x'.repeat(900)+'\n'}).length<250);
});
