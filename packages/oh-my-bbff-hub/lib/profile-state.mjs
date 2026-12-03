// Offline profile-only migration. The caller keeps the whole DSH home fenced
// against launch until both the native storage and profile-state journals commit.
import {createRequire} from 'node:module';
import {basename,dirname,join,resolve} from 'node:path';
import {lstat,mkdir,readFile,readdir,rename,unlink} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {isDeepStrictEqual} from 'node:util';
import {withFileLock,writeFileAtomic} from './atomic.mjs';
import {digest,fingerprint,partitionPaths,requireOffline,vetPartitionPath,loadPartitionRecord} from './migrate-storages.mjs';
import {entryPath} from './launch.mjs';
import {isInstanceProfile} from './state.mjs';

const Y=createRequire(import.meta.url)('yaml');

const plain=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const hash=v=>v===null?null:digest(v);
const hex=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const stamped=v=>typeof v==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(v);
const token=v=>typeof v==='string'&&/^[a-z0-9][a-z0-9_-]{0,127}$/i.test(v);
const jsonName=/^[a-f0-9]{64}\.json$/;
const inboxDir=dir=>join(dir,'oh-my-bbff-team','decision-inbox');
const missing=async p=>{try{return await lstat(p,{bigint:true});}catch(e){if(e.code==='ENOENT')return null;throw e;}};
const identity=s=>s&&`${s.dev}:${s.ino}`;
const string=v=>typeof v==='string';
const int=(min,max)=>v=>Number.isSafeInteger(v)&&v>=min&&v<=max;
const allowed=Object.freeze({
  'ui-theme': ['@deepseek-ai/dsh-client-ui-theme',{preference:v=>['light','dark','system'].includes(v),fontSize:int(10,22),codeFontSize:int(10,16),terminalFontSize:int(10,20),textFontFamily:string,codeFontFamily:string,terminalFontFamily:string}],
  'ui-settings-general': ['@deepseek-ai/dsh-client-ui-settings-general',{welcomeNoticeVersion:string}],
  locale: ['@deepseek-ai/dsh-client-locale',{preference:v=>string(v)&&/^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/.test(v)}],
});

async function nativeFor(entry){
  const req=createRequire(await entryPath(entry));
  const load=name=>import(pathToFileURL(req.resolve(name)).href);
  const [boot,official]=await Promise.all([load('@deepseek-ai/dsh-app-boot'),load('@deepseek-ai/dsh-official-bundles')]);
  return {boot,templates:official.PROFILE_TEMPLATES};
}
async function setup(config,{readOnly=false,verifyTarget=true}={}){
  const paths=partitionPaths(config.home), {sourceProfile,targetProfile}=config;
  if(sourceProfile!=='web')throw Error('Only the shipped web profile can be reset');
  if(!isInstanceProfile(targetProfile)||targetProfile.toLowerCase()===sourceProfile)throw Error('Expected a distinct target profile name');
  const offline=()=>requireOffline(config.inspectOffline,paths.home);
  if(!readOnly)await offline();
  const {boot,templates}=await nativeFor(config.entry);
  const stock=templates.web?.bundles;
  if(!Array.isArray(stock))throw Error('Installed DSH has no shipped Web template');
  const profiles=join(paths.home,boot.PROFILES_DIR), source=boot.resolveProfileDir(sourceProfile,paths.home), target=boot.resolveProfileDir(targetProfile,paths.home);
  const c={...paths,offline,boot,Y,stock,sourceProfile,targetProfile,profiles,source,target,patch:boot.PROFILE_PATCH_FILENAME,
    stateFile:join(paths.meta,'profile-state.json'),stateLock:join(paths.meta,'profile-state-transaction'),beforeMutation:config.beforeMutation};
  await vetPartitionPath(c.home,profiles,{required:true});
  await vetPartitionPath(c.home,c.meta);
  if(verifyTarget)await vetPartitionPath(c.home,target,{required:true});
  return c;
}
async function file(c,path,limit=2**20){
  await vetPartitionPath(c.home,path,{file:true});
  const info=await missing(path);
  if(!info)return null;
  if(info.size>limit)throw Error('Profile state file exceeds its migration size bound');
  return readFile(path);
}
function yaml(c,bytes){
  if(!bytes)return {text:'',document:null};
  const text=bytes.toString('utf8');
  if(!Buffer.from(text).equals(bytes))throw Error('Invalid UTF-8 profile patch');
  const document=c.Y.parseDocument(text,{uniqueKeys:true,strict:true,keepSourceTokens:true});
  if(document.errors.length||!c.Y.isSeq(document.contents))throw Error('Profile patch must be a valid native YAML row sequence');
  return {text,document};
}
function approveRows(c,document){
  const result=new Map();
  const scalar=node=>c.Y.isScalar(node)&&!node.tag&&!node.anchor;
  const pairs=node=>c.Y.isMap(node)&&!node.tag&&!node.anchor;
  for(const node of document?.contents.items||[]){
    if(!c.Y.isMap(node)||node.items.some(pair=>pair.key?.value==='<<'||!scalar(pair.key)))throw Error('Invalid or ambiguous native patch row');
    const idNode=node.get('id',true),id=idNode?.value;
    if(idNode&&!scalar(idNode))throw Error('Invalid or ambiguous native patch id');
    if(!Object.hasOwn(allowed,id))continue;
    if(result.has(id))throw Error('UI row collision: duplicate '+id);
    const [expectedName,fields]=allowed[id], cfg=node.get('config',true), name=node.get('name',true);
    if(!scalar(idNode)||!pairs(node)||!pairs(cfg)||name&&(!scalar(name)||name.value!==expectedName)||node.items.some(pair=>!scalar(pair.key)||!['id','name','config'].includes(pair.key.value)))throw Error('Unsupported UI patch schema: '+id);
    const config={};
    for(const pair of cfg.items){
      const key=pair.key?.value;
      if(!scalar(pair.key)||!Object.hasOwn(fields,key)||!scalar(pair.value)||!fields[key](pair.value.value))throw Error('Unsupported UI patch schema: '+id);
      config[key]=pair.value.value;
    }
    result.set(id,{id,...(name?{name:expectedName}:{}),config});
  }
  return result;
}
function editPatch(c,target,rows){
  if(!rows.length)return {at:0,add:''};
  const {text,document}=target, values=rows.map(row=>JSON.stringify(row));
  const eol=text.includes('\r\n')?'\r\n':'\n';
  if(!document)return {at:0,add:values.map(value=>'- '+value).join(eol)+eol};
  const seq=document.contents;
  if(seq.flow){
    const close=seq.srcToken?.end?.find(token=>token.type==='flow-seq-end');
    if(!close||text[close.offset]!==']')throw Error('Cannot locate native YAML flow sequence close');
    // Native init emits `[]`. For other flow sequences, insert between the
    // existing last item and its closing punctuation, preserving its tail.
    const at=seq.items.length?seq.items.at(-1).range?.[1]:close.offset;
    if(!Number.isSafeInteger(at)||at>close.offset)throw Error('Cannot locate native YAML flow insertion');
    return {at,add:(seq.items.length?', ':'')+values.join(', ')};
  }
  if(seq.srcToken?.type!=='block-seq'||seq.srcToken.indent!==0)throw Error('Unsupported native YAML sequence indentation');
  const at=seq.range[1];
  return {at,add:(at&&!text.slice(0,at).endsWith('\n')?eol:'')+values.map(value=>'- '+value).join(eol)+eol};
}
function addBytes(before,edit){
  if(!edit.add)return before;
  const target=before?.toString('utf8')||'';
  if(edit.at>target.length)throw Error('Profile patch insertion out of range');
  return Buffer.from(target.slice(0,edit.at)+edit.add+target.slice(edit.at));
}
function revertRows(c,content,a){
  if(!a.uiRows.length)return content;
  const {text,document}=yaml(c,content), now=approveRows(c,document), owned=new Set();
  for(const row of a.uiRows){
    if(!isDeepStrictEqual(now.get(row.id)?.config,row.config))throw Error(`Approved UI row ${row.id} changed since cutover`);
    owned.add(row.id);
  }
  const seq=document.contents, parts=seq.srcToken.items, ranges=[];
  const selected=seq.items.map(node=>owned.has(node.get('id',true)?.value));
  if(seq.flow){
    let kept=0;
    seq.items.forEach((node,index)=>{
      if(selected[index])ranges.push(node.range.slice(0,2));
      // Keep one separator before each retained item except the first. Leave
      // every other comment and byte where it was, including trailing comma.
      if(selected[index]||!kept)for(const t of parts[index].start)if(t.type==='comma')ranges.push([t.offset,t.offset+1]);
      if(!selected[index])kept++;
    });
    if(!kept)for(const part of parts.slice(seq.items.length))for(const t of part.start)if(t.type==='comma')ranges.push([t.offset,t.offset+1]);
  }else{
    seq.items.forEach((node,index)=>{
      if(!selected[index])return;
      const start=parts[index].start.find(token=>token.type==='seq-item-ind');
      if(!start)throw Error('Cannot isolate approved YAML row');
      ranges.push([start.offset,node.range[2]]);
    });
  }
  let next=text;
  for(const [start,end] of ranges.sort((x,y)=>y[0]-x[0]))next=next.slice(0,start)+next.slice(end);
  // Only on the byte-identical unchanged version, remove any insertion
  // punctuation/whitespace too. The semantic ownership check above still
  // decides what can be reverted. No stored offsets are used for rollback.
  if(hash(content)===a.targetAfter){
    if(a.targetBefore===null)return null;
    const inserted=text.indexOf(a.uiEdit.add);
    if(inserted>=0&&text.lastIndexOf(a.uiEdit.add)===inserted){
      const exact=Buffer.from(text.slice(0,inserted)+text.slice(inserted+a.uiEdit.add.length));
      if(hash(exact)===a.targetBefore)return exact;
    }
  }
  if(!seq.flow&&selected.every(Boolean))next+='\n[]\n';
  const bytes=Buffer.from(next), remaining=approveRows(c,yaml(c,bytes).document);
  if([...now].some(([id,row])=>owned.has(id)?remaining.has(id):!isDeepStrictEqual(remaining.get(id),row)))throw Error('UI rollback readback differs from the approved deletion');
  return bytes;
}
function validateInbox(name,bytes){
  let value;
  try{value=JSON.parse(bytes);}catch{throw Error('Invalid decision inbox JSON');}
  if(value?.version!==1||!token(value.rootSessionId)||name!==digest(value.rootSessionId)+'.json'||!Array.isArray(value.items)||!Array.isArray(value.batches)||value.items.length>500)throw Error('Invalid decision inbox schema or filename');
  const root=value.rootSessionId, items=new Set(), batches=new Set();
  for(const row of value.batches){
    if(!token(row?.batchId)||batches.has(row.batchId)||!hex(row.signature)||!token(row.messageId)||!Number.isSafeInteger(row.afterSeq)||!stamped(row.answeredAt)||!['saved','queued','admitted','discarded'].includes(row.delivery)||!Array.isArray(row.answers)||!row.answers.length||row.answers.length>50)throw Error('Invalid decision inbox batch schema');
    for(const answer of row.answers)if(!token(answer?.id)||!string(answer.title)||!Array.isArray(answer.selected)||!answer.selected.every(string)||answer.custom!==undefined&&!string(answer.custom))throw Error('Invalid decision inbox answer schema');
    batches.add(row.batchId);
  }
  for(const row of value.items){
    if(!token(row?.id)||items.has(row.id)||row.rootSessionId!==root||row.askerSessionId!==root||!stamped(row.createdAt)||!['pending','answered','cleared'].includes(row.status)||!['single','multi'].includes(row.kind)||!string(row.title)||!string(row.referenceMarkdown)||typeof row.allowCustom!=='boolean'||!Array.isArray(row.options)||!row.options.every(o=>token(o?.id)&&string(o.label))||row.status==='cleared'&&!stamped(row.clearedAt)||row.status==='answered'&&(!batches.has(row.batchId)||!stamped(row.answeredAt)||!Array.isArray(row.answer?.optionIds)||!row.answer.optionIds.every(token)))throw Error('Invalid decision inbox item schema');
    items.add(row.id);
  }
  if(value.batches.some(batch=>batch.answers.some(answer=>!items.has(answer.id))))throw Error('Decision inbox batch refers to an unknown item');
}
async function scanInboxes(c,profile){
  const dir=inboxDir(profile);
  await vetPartitionPath(c.home,dir);
  if(!await missing(dir))return [];
  const names=(await readdir(dir)).sort(), rows=[];
  if(names.length>20000)throw Error('Profile has too many decision inboxes for offline migration');
  for(const name of names){
    if(!jsonName.test(name))throw Error('Unrecognized decision inbox entry');
    const bytes=await file(c,join(dir,name),16*2**20);
    if(!bytes)throw Error('Decision inbox file disappeared');
    validateInbox(name,bytes);rows.push({name,sha256:hash(bytes)});
  }
  return rows;
}
async function inputs(c){
  await vetPartitionPath(c.home,c.source,{required:true});
  await vetPartitionPath(c.home,inboxDir(c.source));await vetPartitionPath(c.home,inboxDir(c.target));
  const from=await file(c,join(c.source,c.patch)), to=await file(c,join(c.target,c.patch));
  // Only approved scalar fields ever leave the source parse tree. The target's
  // unrelated rows, raw comments and ordering survive as the exact old bytes.
  const parsed=yaml(c,to), source=approveRows(c,yaml(c,from).document), dest=approveRows(c,parsed.document), rows=[];
  for(const [id,row] of source){
    const existing=dest.get(id);
    if(!existing)rows.push(row);
    else if(!isDeepStrictEqual(existing.config,row.config))throw Error('UI row collision: '+id);
  }
  const uiEdit=editPatch(c,parsed,rows), next=addBytes(to,uiEdit), merged=approveRows(c,yaml(c,next).document);
  if([...source].some(([id,row])=>!isDeepStrictEqual(merged.get(id)?.config,row.config))||[...dest].some(([id,row])=>!isDeepStrictEqual(merged.get(id),row)))throw Error('UI row readback did not match the approved append');
  const [inboxes,targetInboxes]=await Promise.all([scanInboxes(c,c.source),scanInboxes(c,c.target)]);
  const existing=new Set(targetInboxes.map(row=>row.name));
  for(const {name} of inboxes)if(existing.has(name))throw Error('Decision inbox collision: '+name);
  const sourceManifest=await file(c,join(c.source,'package.json'));
  if(!sourceManifest)throw Error('Native source profile manifest is missing');
  const facts={version:1,home:c.home,sourceProfile:c.sourceProfile,targetProfile:c.targetProfile,stock:c.stock,
    sourceIdentity:identity(await missing(c.source)),targetIdentity:identity(await missing(c.target)),sourceManifest:hash(sourceManifest),sourcePatch:hash(from),targetBefore:hash(to),targetAfter:hash(next),uiEdit,uiAdded:rows.map(row=>row.id),uiRows:rows,inboxes,targetInboxes};
  return {...facts,id:fingerprint(facts)};
}
function locations(c,journal){
  if(!stamped(journal.startedAt))throw Error('Invalid profile state journal timestamp');
  const key='.bbff-'+c.sourceProfile+'-'+journal.startedAt.replace(/[:.]/g,'-')+'-'+journal.approval.id;
  return {backup:join(c.profiles,key+'-original'),stockStash:join(c.profiles,key+'-stock'),stageRoot:join(c.meta,key),stage:join(c.meta,key,c.sourceProfile)};
}
function approval(c,journal,id){
  const {approval:a}=journal;
  const validRows=rows=>Array.isArray(rows)&&rows.every(row=>jsonName.test(row?.name)&&hex(row.sha256));
  if(journal.version!==1||!hex(id)||a?.id!==id||a.version!==1||a.home!==c.home||a.sourceProfile!==c.sourceProfile||a.targetProfile!==c.targetProfile||!isDeepStrictEqual(a.stock,c.stock)||!validRows(a.inboxes)||!validRows(a.targetInboxes))throw Error('Incompatible profile state journal');
  const {id:_,...facts}=a;
  if(fingerprint(facts)!==id)throw Error('Profile state journal approval fingerprint mismatch');
  return a;
}
async function save(c,journal){
  await vetPartitionPath(c.home,c.stateFile,{file:true});await c.offline();
  await writeFileAtomic(c.stateFile,JSON.stringify(journal,null,2)+'\n');
}
async function transaction(c,fn){
  await mkdir(c.meta,{recursive:true,mode:0o700});await vetPartitionPath(c.home,c.meta,{required:true});
  return withFileLock(c.stateLock,async()=>{await c.offline();return fn(await loadPartitionRecord(c,c.stateFile));});
}
async function move(c,from,to,{file:regular=false}={}){
  await vetPartitionPath(c.home,from,{file:regular,required:true});await vetPartitionPath(c.home,to,{file:regular});
  if(await missing(to))throw Error('Profile state rename collision: '+basename(to));
  const targetParent=await missing(dirname(to)),source=await missing(from);
  if(!targetParent?.isDirectory()||source?.dev!==targetParent.dev)throw Error('Profile state requires a same-volume rename');
  // Only rename the directory object. Never traverse, copy or delete a junction.
  await c.offline();await rename(from,to);
}
async function proveOriginal(c,a,path){
  await vetPartitionPath(c.home,path,{required:true});
  if(identity(await missing(path))!==a.sourceIdentity||hash(await file(c,join(path,'package.json')))!==a.sourceManifest||hash(await file(c,join(path,c.patch)))!==a.sourcePatch)throw Error('Original profile changed since approval');
}
async function proveStock(c,path){
  await vetPartitionPath(c.home,path,{required:true});
  const patch=await file(c,join(path,c.patch)), data=await file(c,join(path,'package.json'));
  if(!data||!patch||yaml(c,patch).document.contents.items.length)throw Error('Recreated stock profile patch is not empty');
  const manifest=JSON.parse(data);
  if(!isDeepStrictEqual(manifest.dsh?.profile?.bundles,c.stock)||!plain(manifest.dependencies)||Object.keys(manifest.dependencies).length)throw Error('Recreated profile is not stock');
  return manifest;
}
async function planMoves(c,a,original,forward,journal){
  if(identity(await missing(c.target))!==a.targetIdentity)throw Error('Target profile changed since approval');
  const left=inboxDir(original),right=inboxDir(c.target);
  await vetPartitionPath(c.home,left);await vetPartitionPath(c.home,right);
  const moved=new Set(a.inboxes.map(row=>row.name));
  const [originalRows,targetRows]=await Promise.all([scanInboxes(c,original),scanInboxes(c,c.target)]);
  if(originalRows.some(row=>!moved.has(row.name))||!isDeepStrictEqual(targetRows.filter(row=>!moved.has(row.name)),a.targetInboxes))throw Error('Decision inbox inventory changed since approval; reconcile new or changed records before continuing');
  const moves=[];
  for(const {name,sha256} of a.inboxes){
    const from=join(forward?left:right,name),to=join(forward?right:left,name);
    const before=await file(c,from,16*2**20),after=await file(c,to,16*2**20);
    if(before&&after)throw Error('Decision inbox collision: '+name);
    if(hash(before??after)!==sha256)throw Error('Decision inbox changed since approval: '+name);
    if(before)moves.push({from,to,sha256});
  }
  const target=join(c.target,c.patch), content=await file(c,target), current=hash(content);
  let next=content, rollbackPatch;
  if(forward){
    if(current!==a.targetBefore&&current!==a.targetAfter)throw Error('Target profile patch changed since approval');
    if(current!==a.targetAfter)next=addBytes(content,a.uiEdit);
    if(hash(next)!==a.targetAfter)throw Error('Approved patch bytes did not reproduce');
  }else if(journal.rollbackPatch){
    rollbackPatch=journal.rollbackPatch;
    if(current!==rollbackPatch.after){
      if(current!==rollbackPatch.before)throw Error('Target profile patch changed during rollback');
      next=revertRows(c,content,a);
      if(hash(next)!==rollbackPatch.after)throw Error('Approved UI rollback differs from the prepared journal');
    }
  }else{
    // A prepared forward transaction may not have reached the UI write. For
    // an activated transaction a missing row is a change, not proof of undo.
    if(journal.phase!=='prepared'||current!==a.targetBefore)next=revertRows(c,content,a);
    rollbackPatch={before:current,after:hash(next)};
  }
  return {target,patch:current===hash(next)?undefined:next,moves,rollbackPatch};
}
async function applyMoves(c,plan){
  if(plan.patch!==undefined){
    await c.offline();
    if(plan.patch===null)await unlink(plan.target);
    else await writeFileAtomic(plan.target,plan.patch);
    if(hash(await file(c,plan.target))!==hash(plan.patch))throw Error('Target profile patch readback differs');
  }
  for(const {from,to,sha256} of plan.moves){
    await c.offline();await mkdir(dirname(to),{recursive:true,mode:0o700});
    await move(c,from,to,{file:true});
    if(hash(await file(c,to,16*2**20))!==sha256||await missing(from))throw Error('Decision inbox rename readback differs');
  }
}
export async function planProfileState(config){
  const c=await setup(config);
  if(await loadPartitionRecord(c,c.stateFile))throw Error('Profile state migration already has a journal; resume or roll back the approved ID');
  return inputs(c);
}
export async function applyProfileState(config,id){
  if(!hex(id))throw Error('Exact profile state approval ID required');
  const c=await setup(config);
  return transaction(c,async saved=>{
    let journal=saved;
    if(!journal){
      const a=await inputs(c);if(a.id!==id)throw Error('Profile state approval fingerprint changed');
      journal={version:1,phase:'prepared',approval:a,startedAt:new Date().toISOString()};
      const p=locations(c,journal);
      for(const path of [p.backup,p.stockStash,p.stageRoot])if(await missing(path))throw Error('Unjournaled profile backup collision');
      await c.beforeMutation?.();
      await save(c,journal);
    }
    const a=approval(c,journal,id), p=locations(c,journal);
    if(!['prepared','activated'].includes(journal.phase))throw Error('Profile state migration already rolling back');
    const original=(await missing(p.backup))?p.backup:c.source;
    await proveOriginal(c,a,original);
    const pending=await planMoves(c,a,original,true);
    if(journal.phase==='activated'){
      if(original!==p.backup||pending.moves.length||pending.patch!==undefined)throw Error('Activated profile state differs from its approval');
      return {...journal,...p,alreadyApplied:true};
    }
    if(saved)await c.beforeMutation?.();
    await applyMoves(c,pending);
    if(original===c.source)await move(c,c.source,p.backup);
    if(!await missing(c.source)){
      await vetPartitionPath(c.home,p.stage);await c.offline();await mkdir(p.stage,{recursive:true,mode:0o700});
      const initial=new Set(['package.json',c.patch,'pnpm-workspace.yaml']);
      for(const name of await readdir(p.stage)){
        if(!initial.has(name))throw Error('Unexpected entry in stock staging directory');
        await vetPartitionPath(c.home,join(p.stage,name),{file:true,required:true});
      }
      await c.offline();c.boot.initProfile(p.stage,c.stock);await proveStock(c,p.stage);
      await move(c,p.stage,c.source);
    }
    await proveOriginal(c,a,p.backup);await proveStock(c,c.source);
    journal={...journal,phase:'activated'};await save(c,journal);
    return {...journal,...p,alreadyApplied:false};
  });
}
function currentRows(c,bytes){return approveRows(c,yaml(c,bytes).document);}
function carryUi(c,old,rows){
  const wanted=new Map(rows.map(row=>[row.id,row]));
  const removed=[...currentRows(c,old).values()].filter(row=>!wanted.has(row.id));
  // Existing rows that were reset on base must not resurrect on restored web.
  const retained=removed.length?revertRows(c,old,{uiRows:removed,targetAfter:undefined}):old;
  let {text,document}=yaml(c,retained);
  const existing=approveRows(c,document), edits=[];
  for(const node of document?.contents.items||[]){
    const id=node.get('id',true)?.value, row=wanted.get(id), prior=existing.get(id);
    if(!row||isDeepStrictEqual(row.config,prior?.config))continue;
    const [start,end]=node.range;
    const suffix=text.slice(start,end).match(/\r?\n$/)?.[0]||'';
    const replacement={id,...(prior?.name?{name:prior.name}:{}),config:row.config};
    edits.push({start,end,next:JSON.stringify(replacement)+suffix});
  }
  for(const {start,end,next} of edits.sort((a,b)=>b.start-a.start))text=text.slice(0,start)+next+text.slice(end);
  const replaced=retained===null?null:Buffer.from(text), additions=rows.filter(row=>!existing.has(row.id));
  const result=addBytes(replaced,editPatch(c,yaml(c,replaced),additions));
  const observed=currentRows(c,result);
  if(observed.size!==wanted.size||rows.some(row=>!isDeepStrictEqual(observed.get(row.id)?.config,row.config)))throw Error('Restored UI rows differ from current base values');
  return result;
}
function cleanBase(c,base,a){
  const rows=currentRows(c,base);
  // Preserve any edited preference and every unrelated base byte. When the
  // caller never edited the imported preferences, undo our original append.
  return a.uiRows.every(row=>isDeepStrictEqual(rows.get(row.id)?.config,row.config))?revertRows(c,base,a):base;
}
const makeRollback=facts=>({...facts,id:fingerprint(facts)});
function checkRollback(record,activationId){
  const {id,...facts}=record;
  if(!hex(id)||record.activationId!==activationId||fingerprint(facts)!==id)throw Error('Invalid profile state rollback approval');
  return record;
}
// These directories have separate native checks (storage merge, installed
// composition, or inbox custody), or are native install log output.
const inlineSeparateDirs=new Set(['storages','node_modules','.plugin-manager/logs','oh-my-bbff-team/decision-inbox']);
// Skip only the directory marker, never its unclassified descendants.
const inlineScaffolds=new Set(['.plugin-manager','oh-my-bbff-team','oh-my-bbff-widgets','oh-my-bbff-widgets/session-views','oh-my-bbff-memory','oh-my-bbff-memory/session-read-models']);
const uuid='[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const inlineProjections=[
  new RegExp(`^(?:oh-my-bbff-widgets/session-views|oh-my-bbff-memory/session-read-models)/[a-f0-9]{64}\\.json(?:\\.${uuid}\\.tmp)?$`),
  new RegExp(`^oh-my-bbff-widgets/exposure-snapshots\\.json(?:\\.${uuid}\\.tmp)?$`),
  /^oh-my-bbff-widgets\/foreign-session-policy\.json(?:\.[0-9a-f]{24}\.tmp)?$/,
];
// The newer Widgets retired catalog.json, but older versions recorded user
// forget tombstones there. Keep it sealed. The policy watermark and cache
// bytes are left parked in the template, not promoted to the restored Web.
const inlineRuntimeFile=path=>inlineProjections.some(pattern=>pattern.test(path));
// DSH's CLI writes this exact empty include root on composition and Web
// startup. Absence before first stock launch is equivalent to those bytes,
// not to an arbitrary file at this path. Unknown bytes remain protected.
const nativeEmptyRoot='c300dcf2ebc5f02062d6591268d29d3db6fe45e0cb138f5467276fe2ba06076e';
const inlineBudget=4*2**20; // per profile; two projections share the 16 MiB journal with custody data
async function inlineSurface(c,dir){
  let budget=0;const facts=Object.create(null), profile=basename(dir);
  const unsafe=(path,reason,code='UNDO_PROFILE_SURFACE_UNVERIFIED')=>Object.assign(Error(`Cannot verify ${profile}/${path}: ${reason}. Keep this setup instead.`),{code,status:409});
  function record(path,value){
    budget+=Buffer.byteLength(JSON.stringify(path))+Buffer.byteLength(JSON.stringify(value))+4;
    if(budget>inlineBudget)throw unsafe(path,`the protected path inventory exceeds ${inlineBudget/2**20} MiB; rebuildable projections do not count toward this limit`,'UNDO_PROFILE_SURFACE_LIMIT');
    facts[path]=value;
  }
  async function scan(at,names){
    for(const entry of await readdir(at,{withFileTypes:true})){
      const rel=[...names,entry.name].join('/'), path=join(at,entry.name);
      if(entry.isSymbolicLink())throw unsafe(rel,'the entry is a link or junction');
      if(entry.isDirectory()){
        await vetPartitionPath(c.home,path,{required:true});
        if(inlineSeparateDirs.has(rel))continue;
        if(!inlineScaffolds.has(rel))record(rel,'directory');
        await scan(path,[...names,entry.name]);
      }else if(entry.isFile()){
        if(inlineRuntimeFile(rel))continue;
        let bytes;
        try{bytes=await file(c,path,8*2**20);}catch(e){throw unsafe(rel,e.message);}
        if(!bytes)throw unsafe(rel,'the entry disappeared during verification');
        if(rel===c.patch){
          const {text,document}=yaml(c,bytes);const prefs=approveRows(c,document);
          let body=text;
          for(const node of (document?.contents.items??[]).filter(n=>prefs.has(n.get('id'))).reverse())body=body.slice(0,node.range[0])+body.slice(node.range[2]);
          record(rel,hash(Buffer.from(body)));
        }else{
          const sha=hash(bytes);
          if(rel!=='cordis.yml'||sha!==nativeEmptyRoot)record(rel,sha);
        }
      }else throw unsafe(rel,'the entry is not a regular file or directory');
    }
  }
  await vetPartitionPath(c.home,dir,{required:true});await scan(dir,[]);return facts;
}
const projectInlineReceipt=records=>Object.assign(Object.create(null),Object.fromEntries(Object.entries(records).filter(([path,value])=>value==='directory'?!inlineScaffolds.has(path):!inlineRuntimeFile(path))));
function readInlineSeal(saved){
  const {id,...inputs}=saved.inlineSeal??{};
  if(!id||fingerprint(inputs)!==id||!plain(inputs.web)||!plain(inputs.template))throw Error('The original inline profile seal could not be verified');
  // Validate 0.8.6 receipts as recorded, then compare their protected facts
  // using the corrected policy. Never rebaseline against the live profile.
  return {...inputs,web:projectInlineReceipt(inputs.web),template:projectInlineReceipt(inputs.template)};
}
export async function sealInlineProfileState(config,id,bundles){
  const c=await setup(config);
  return transaction(c,async saved=>{
    const a=approval(c,saved,id);
    if(saved.phase!=='activated')throw Error('Cannot seal an incomplete profile switch');
    await proveOriginal(c,a,locations(c,saved).backup);
    const inputs={web:await inlineSurface(c,c.source),template:await inlineSurface(c,c.target),bundles};
    if(saved.inlineSeal){
      if(fingerprint(readInlineSeal(saved))!==fingerprint(inputs))throw Error('Inline switch surface changed');
      return;
    }
    await save(c,{...saved,inlineSeal:{...inputs,id:fingerprint(inputs)}});
  });
}
export async function verifyInlineProfileState(config,id,bundles){
  const c=await setup(config,{readOnly:true}), saved=await loadPartitionRecord(c,c.stateFile,{required:true});
  approval(c,saved,id);
  const inputs=readInlineSeal(saved);
  const diff=[];
  for(const [key,dir] of [['web',c.source],['template',c.target]]){
    const now=await inlineSurface(c,dir), prior=inputs[key];
    for(const path of new Set([...Object.keys(now),...Object.keys(prior)]))if(now[path]!==prior[path])diff.push(`${key}/${path}`);
  }
  if(fingerprint(inputs.bundles)!==fingerprint(bundles))diff.push('profiles/node_modules (bundle composition)');
  if(diff.length)throw Object.assign(Error(`Undo would overwrite edits: ${diff.slice(0,20).join(', ')}. Keep this setup instead.`),{code:'UNDO_PROFILE_CHANGED',status:409});
}
async function carryFacts(c,a,p){
  await proveOriginal(c,a,p.backup);
  await vetPartitionPath(c.home,c.source,{required:true});
  if(await missing(p.stockStash))throw Error('Stock profile archive collision');
  if(identity(await missing(c.target))!==a.targetIdentity)throw Error('Target profile changed since approval');
  const [escaped,base,old,baseRows,escapeRows,archivedRows]=await Promise.all([
    file(c,join(c.source,c.patch)),file(c,join(c.target,c.patch)),file(c,join(p.backup,c.patch)),
    scanInboxes(c,c.target),scanInboxes(c,c.source),scanInboxes(c,p.backup),
  ]);
  const names=new Set();
  for(const {name} of [...baseRows,...escapeRows,...archivedRows]){
    if(names.has(name))throw Error('Decision inbox collision: '+name);
    names.add(name);
  }
  const prefs=currentRows(c,base);
  for(const [id,row] of currentRows(c,escaped))if(!isDeepStrictEqual(prefs.get(id)?.config,row.config))throw Error('Escape UI row collision: '+id);
  const uiRows=[...prefs.values()];
  return makeRollback({version:1,activationId:a.id,kind:'carry-current',
    escapeIdentity:identity(await missing(c.source)),escapePatch:hash(escaped),uiRows,
    baseRows,escapeRows,archivedRows,basePatch:{before:hash(base),after:hash(cleanBase(c,base,a))},
    webPatch:{before:hash(old),after:hash(carryUi(c,old,uiRows))}});
}
async function carryPlan(c,a,p,r){
  const original=await missing(p.backup)?p.backup:c.source;
  const stash=await missing(p.stockStash), live=await missing(c.source);
  if(original===p.backup&&stash&&live)throw Error('Stock profile archive collision');
  const escape=stash?p.stockStash:c.source;
  const [old,base,escaped,atWeb,atBase,atEscape]=await Promise.all([
    file(c,join(original,c.patch)),file(c,join(c.target,c.patch)),file(c,join(escape,c.patch)),
    scanInboxes(c,original),scanInboxes(c,c.target),scanInboxes(c,escape),
  ]);
  if(identity(await missing(original))!==a.sourceIdentity||hash(await file(c,join(original,'package.json')))!==a.sourceManifest)throw Error('Original profile changed since approval');
  if(identity(await missing(c.target))!==a.targetIdentity||identity(await missing(escape))!==r.escapeIdentity||hash(escaped)!==r.escapePatch)throw Error('A profile changed since rollback approval');
  const baseNames=new Set(r.baseRows.map(row=>row.name)), escapeNames=new Set(r.escapeRows.map(row=>row.name));
  const finalNames=new Set([...baseNames,...escapeNames,...r.archivedRows.map(row=>row.name)]);
  if(atWeb.some(row=>!finalNames.has(row.name))||atBase.some(row=>!baseNames.has(row.name))||atEscape.some(row=>!escapeNames.has(row.name)))throw Error('Decision inbox inventory changed after rollback approval');
  const atOriginal=new Map(atWeb.map(row=>[row.name,row.sha256]));
  for(const row of r.archivedRows)if(atOriginal.get(row.name)!==row.sha256)throw Error('Decision inbox in the original backup changed');
  const moves=[];
  for(const [from,rows,current] of [[c.target,r.baseRows,atBase],[escape,r.escapeRows,atEscape]]){
    const observed=new Map(current.map(row=>[row.name,row.sha256]));
    for(const row of rows){
      const before=observed.get(row.name), after=atOriginal.get(row.name);
      if(before&&after)throw Error('Decision inbox collision: '+row.name);
      if((before??after)!==row.sha256)throw Error('Decision inbox changed after rollback approval: '+row.name);
      if(before)moves.push({from:join(inboxDir(from),row.name),to:join(inboxDir(original),row.name),sha256:row.sha256});
    }
  }
  function patch(bytes,expected,compute){
    const current=hash(bytes);
    if(current===expected.after)return undefined;
    if(current!==expected.before)throw Error('Profile patch changed after rollback approval');
    const next=compute(bytes);
    if(hash(next)!==expected.after)throw Error('Profile patch rollback output differs from approval');
    return next;
  }
  return {original,stash,live,escape,patches:[
    {target:join(original,c.patch),patch:patch(old,r.webPatch,bytes=>carryUi(c,bytes,r.uiRows)),moves:[]},
    {target:join(c.target,c.patch),patch:patch(base,r.basePatch,bytes=>cleanBase(c,bytes,a)),moves:[]},
  ],moves};
}
async function rollbackPlan(c,saved,id){
  if(!saved||!['prepared','activated','rollback-prepared','rolled-back'].includes(saved.phase))throw Error('Profile state journal required');
  const a=approval(c,saved,id), p=locations(c,saved);
  const previous=saved.rollbackProof&&checkRollback(saved.rollbackProof,id);
  if(saved.phase==='activated'||previous?.kind==='carry-current'){
    const proof=previous||await carryFacts(c,a,p);
    return {proof,p,...await carryPlan(c,a,p,proof)};
  }
  const original=(await missing(p.backup))?p.backup:c.source;
  await proveOriginal(c,a,original);
  const pending=await planMoves(c,a,original,false,saved);
  const live=await missing(c.source), stash=await missing(p.stockStash);
  if(original===p.backup&&live){
    await vetPartitionPath(c.home,c.source,{required:true});
    if(stash)throw Error('Stock profile archive collision');
  }
  const proof=previous||makeRollback({version:1,activationId:id,kind:'restore-prepared',patch:pending.rollbackPatch,
    sourceIdentity:identity(live),inboxes:a.inboxes,moves:pending.moves.map(x=>basename(x.from))});
  return {proof,p,original,live,stash,patches:[{...pending,moves:[]}],moves:pending.moves,rollbackPatch:pending.rollbackPatch};
}
/** Read-only admission check; the Hub can run this and storage preview before
 * authorizing either write. The approved ID binds the live custody snapshot. */
export async function planProfileStateRollback(config,activationId){
  const c=await setup(config), saved=await loadPartitionRecord(c,c.stateFile);
  const {proof}=await rollbackPlan(c,saved,activationId);
  return {id:proof.id,activationId:proof.activationId,kind:proof.kind};
}
/** Read only. Reuse the custody rules, but never take a write lock or resume a move. */
export async function inspectProfileCustody(config,{id,rollbackId,exact,journalPath}){
  // Terminal Undo verifies restored Web and committed custody, not the
  // parked work template. Exact checks and all mutations still require it.
  const c=await setup(config,{readOnly:true,verifyTarget:!rollbackId||exact!==false}), saved=await loadPartitionRecord(c,journalPath??c.stateFile,{required:true});
  const a=approval(c,saved,id), p=locations(c,saved);
  if(rollbackId){
    if(saved.phase!=='rolled-back'||checkRollback(saved.rollbackProof,id).id!==rollbackId||await missing(p.backup)||!await missing(p.stockStash))throw Error('Profile Undo custody is not committed');
    if(exact){
      const plan=await rollbackPlan(c,saved,id);
      if(plan.original!==c.source||plan.moves.length||plan.patches.some(x=>x.patch!==undefined))throw Error('Restored inbox or UI bytes disagree with the approved Undo');
    }else{
      if(identity(await missing(c.source))!==a.sourceIdentity||hash(await file(c,join(c.source,'package.json')))!==a.sourceManifest)throw Error('Original Web profile identity differs from Undo');
      await scanInboxes(c,c.source);
    }
    return;
  }
  if(saved.phase!=='activated')throw Error('Profile custody is not committed');
  await proveOriginal(c,a,p.backup);
  if(await missing(join(c.source,'vendor-packages')))throw Error('Stock Web still has a vendor package path');
  if(exact){
    const pending=await planMoves(c,a,p.backup,true);
    if(pending.moves.length||pending.patch!==undefined||(await scanInboxes(c,c.source)).length)throw Error('Inbox or UI custody differs from the approved switch');
  }else{
    const [archived,live]=await Promise.all([scanInboxes(c,p.backup),scanInboxes(c,c.target)]);
    const present=new Set(live.map(row=>row.name));
    if(archived.length||a.inboxes.some(row=>!present.has(row.name)))throw Error('The original inbox files are missing from their active owner');
  }
}
export async function rollbackProfileState(config,id,expectedRollbackId){
  if(!hex(id)||expectedRollbackId!==undefined&&!hex(expectedRollbackId))throw Error('Exact profile state approval ID required');
  const c=await setup(config);
  return transaction(c,async saved=>{
    const pending=await rollbackPlan(c,saved,id), {proof,p,original,live}=pending;
    if(expectedRollbackId!==undefined&&proof.id!==expectedRollbackId)throw Error('Profile state rollback approval fingerprint changed');
    if(saved.phase==='rolled-back'){
      if(original!==c.source||pending.moves.length||pending.patches.some(x=>x.patch!==undefined))throw Error('Rolled-back profile differs from approval');
      return {...saved,...p,alreadyApplied:true};
    }
    let journal={...saved,phase:'rollback-prepared',rollbackProof:proof,...(pending.rollbackPatch?{rollbackPatch:pending.rollbackPatch}:{})};
    await c.beforeMutation?.();await save(c,journal);
    for(const patch of pending.patches)await applyMoves(c,patch);
    await applyMoves(c,{moves:pending.moves});
    if(original===p.backup){
      if(live)await move(c,c.source,p.stockStash);
      await move(c,p.backup,c.source);
    }
    journal={...journal,phase:'rolled-back'};
    const after=await rollbackPlan(c,journal,id);
    if(after.original!==c.source||after.moves.length||after.patches.some(x=>x.patch!==undefined))throw Error('Restored profile does not match rollback approval');
    await save(c,journal);
    return {...journal,...p,alreadyApplied:false};
  });
}
