import {basename} from 'node:path';
import {pathKey} from './workspace-routing.js';
import {readStorages,SCHEDULE_FILE,WORKSPACE_FILE} from './storage-domains.mjs';

const encode=value=>Buffer.from(JSON.stringify(value,null,2)+'\n');
const stable=value=>Array.isArray(value)?value.map(stable):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(k=>[k,stable(value[k])])):value;
const equal=(a,b)=>JSON.stringify(stable(a))===JSON.stringify(stable(b));
const fail=reason=>Object.assign(Error(reason),{code:'STOCK_ESCAPE_CONFLICT',status:409});
export function readEscapeStorage(files){
  const emptyWorkspace={unit:{name:'workspace',version:2},global:{initialized:true,workspaceIds:[]},tables:{workspaces:{}}};
  const emptySchedule={unit:{name:'schedule',version:2},global:null,tables:{tasks:{}}};
  return readStorages({[WORKSPACE_FILE]:encode(emptyWorkspace),[SCHEDULE_FILE]:encode(emptySchedule),...files});
}

/** Old stock-generated workspace IDs are aliases, not authority. New rows
 * and independent edits are preserved, and ambiguous changes block Undo. */
export function mergeEscapeUndo({work,escape,original,ownership}){
  const w=readStorages(work), e=readEscapeStorage(escape), base=readStorages(original);
  const workspaces=Object.assign(Object.create(null),w.ws), tasks=Object.assign(Object.create(null),w.ts), known=new Map(), common=new Map(), sessions=new Map();
  function index(rows,catalog,side){
    for(const [id,row] of Object.entries(rows)){
      const key=pathKey(row.path);
      if(catalog.has(key))throw fail(`Duplicate ${side} workspace path. Resolve the duplicate before Undo.`);
      catalog.set(key,{id,row});
    }
  }
  index(w.ws,known,'work');index(base.ws,common,'original');const escapePaths=new Map();index(e.ws,escapePaths,'escape');
  for(const [key,{row}] of known)for(const id of row.sessionIds){if(sessions.has(id))throw fail('Work session membership is ambiguous.');sessions.set(id,key);}
  const order=w.g.workspaceIds.slice(), aliases=new Map(), workFields=new Set(['path','sessionIds','createdAt','updatedAt']);
  for(const escapeId of e.g.workspaceIds){
    const stock=e.ws[escapeId], key=pathKey(stock.path), live=known.get(key), frozen=common.get(key)?.row;
    const derived=Object.keys(stock).length===5&&stock.title===basename(stock.path)&&Number.isFinite(Date.parse(stock.createdAt))&&stock.updatedAt===stock.createdAt;
    if(key===ownership.dreamingCwd){
      const residents=new Set([ownership.residentSessionId,...ownership.previousResidentSessionIds??[]]);
      // Stock discovers shared headers on first use, including the worker.
      // Its generated projection is not an independent workspace edit.
      if(derived&&stock.sessionIds.length&&stock.sessionIds.every(id=>residents.has(id)&&ownership.sessionCwds[id]===key)&&e.g.defaultWorkspaceId!==escapeId)continue;
      throw fail('The escape workspace overlaps private Dreaming.');
    }
    if(Object.hasOwn(workspaces,escapeId)&&live?.id!==escapeId)throw fail('An escape workspace ID is also used at a different work path.');
    for(const id of stock.sessionIds){
      if(id===ownership.residentSessionId||(ownership.previousResidentSessionIds??[]).includes(id)||sessions.has(id)&&sessions.get(id)!==key)throw fail(`Session ${id} belongs to another workspace.`);
      if(sessions.get(id)!==key&&ownership.sessionCwds[id]!==key)throw fail(`Cannot verify escape session ${id} belongs to its saved workspace.`);
      sessions.set(id,key);
    }
    if(!live){workspaces[escapeId]=stock;order.push(escapeId);aliases.set(escapeId,escapeId);continue;}
    if(!stock.sessionIds.some(id=>live.row.sessionIds.includes(id))&&stock.sessionIds.length&&live.row.sessionIds.length)
      throw fail('Cannot prove escape and work rows at the same path refer to the same workspace.');
    const merged={...live.row,sessionIds:[...new Set([...live.row.sessionIds,...stock.sessionIds])]};
    if(!derived)for(const [field,value] of Object.entries(stock))if(!workFields.has(field)&&!equal(merged[field],value)){
      // A generated default title is never evidence of an owner edit.
      if(field==='title'&&value===basename(stock.path))continue;
      if(!frozen||!equal(merged[field],frozen[field]))throw fail(`Escape and work both changed workspace field ${field}. Reconcile it before Undo.`);
      merged[field]=value;
    }
    workspaces[live.id]=merged;aliases.set(escapeId,live.id);
  }
  if(Object.keys(e.ts).length&&e.s.unit.version!==w.s.unit.version)throw fail('Escape and work schedule versions differ.');
  for(const [id,row] of Object.entries(e.ts)){
    if(Object.hasOwn(tasks,id)||id===ownership.residentTaskId)throw fail(`Schedule ${id} is also present in a work root. Reconcile it before Undo.`);
    if(ownership.residentSessionId&&[row.target?.sessionId,row.sessionId,row.pendingDelivery?.targetSessionId].some(x=>x===ownership.residentSessionId||(ownership.previousResidentSessionIds??[]).includes(x)))throw fail('An escape schedule references private Dreaming.');
    tasks[id]=row;
  }
  const pins=new Set([...w.pins,...e.pins]), archives=new Set([...w.archives,...e.archives]);
  if([...pins].some(id=>archives.has(id)))throw fail('Escape and work have competing pin and archive decisions.');
  const g={...w.g,workspaceIds:order,pinnedSessionIds:[...pins],archivedSessionIds:[...archives]};
  if(e.g.defaultWorkspaceId!==undefined){
    const selected=aliases.get(e.g.defaultWorkspaceId);
    if(g.defaultWorkspaceId!==undefined&&g.defaultWorkspaceId!==selected&&g.defaultWorkspaceId!==base.g.defaultWorkspaceId)throw fail('Escape and work selected different default workspaces.');
    g.defaultWorkspaceId=selected;
  }
  return {...e.cache,...w.cache,[WORKSPACE_FILE]:encode({...w.w,global:g,tables:{workspaces}}),[SCHEDULE_FILE]:encode({...w.s,tables:{tasks}})};
}
