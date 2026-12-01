// Browser-side allowlist for the existing private worker control channel.
const commands={view:[],models:['provider','model'],candidates:['cursor'],candidate:['id'],configure:['settings'],
  'retry-apply':[],rotate:[],'candidate-decision':['id','status','reason']};
export const writesDreaming=command=>['configure','retry-apply','rotate','candidate-decision'].includes(command);
const object=v=>v&&typeof v==='object'&&!Array.isArray(v);
const text=(v,n=256)=>typeof v==='string'&&v.length>0&&v.length<=n&&v.trim()===v&&!/[\x00-\x1f\x7f]/.test(v);
const id=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const fields=(v,list)=>object(v)&&Object.keys(v).every(k=>list.includes(k));
const number=v=>typeof v==='number'&&Number.isFinite(v);
const nat=v=>Number.isSafeInteger(v)&&v>=0;
const modelRoute=v=>fields(v,['provider','model','reasoningEffort'])&&text(v.provider)&&text(v.model)&&(v.reasoningEffort===undefined||text(v.reasoningEffort));
const settingKeys=['modelRoute','wakeIntervalHours','rotationEnabled','rotationContextRatio'];
export function normalizeDreamingManage(input){
  if(!object(input)||input.version!==1||!Object.hasOwn(commands,input.command))return null;
  const c=input.command, write=writesDreaming(c), keys=['version','command',...commands[c],...(write?['expectedRevision','confirm']:[])];
  if(!fields(input,keys)||write&&(!text(input.expectedRevision)||input.confirm!==true))return null;
  if(c==='models'&&(input.provider!==undefined&&!text(input.provider)||input.model!==undefined&&(!input.provider||!text(input.model))))return null;
  if(c==='candidates'&&input.cursor!==undefined&&!nat(input.cursor))return null;
  if((c==='candidate'||c==='candidate-decision')&&!id(input.id))return null;
  if(c==='candidate-decision'&&(!['reviewed','rejected'].includes(input.status)||!text(input.reason,1000)))return null;
  if(c==='configure'){
    const s=input.settings;
    if(!fields(s,settingKeys)||!Object.keys(s).length||s.modelRoute!==undefined&&!modelRoute(s.modelRoute)||
      s.wakeIntervalHours!==undefined&&!number(s.wakeIntervalHours)||s.rotationEnabled!==undefined&&typeof s.rotationEnabled!=='boolean'||
      s.rotationContextRatio!==undefined&&!number(s.rotationContextRatio))return null;
  }
  return {...input,action:'manage'};
}
const stripRoute=r=>r===null?null:modelRoute(r)?{provider:r.provider,model:r.model,...(r.reasoningEffort?{reasoningEffort:r.reasoningEffort}:{})}:undefined;
function view(raw){
  const s=raw?.settings,e=raw?.effective,p=raw?.pending;
  const saved=stripRoute(s?.modelRoute), effective=stripRoute(e?.modelRoute), last=stripRoute(e?.lastRequestRoute);
  if(!text(raw?.revision)||saved===undefined||effective===undefined||last===undefined||!number(s.wakeIntervalHours)||typeof s.rotationEnabled!=='boolean'||!number(s.rotationContextRatio)||e.wakeIntervalHours!==null&&!number(e.wakeIntervalHours)||
    !Array.isArray(p)||p.length>3||new Set(p).size!==p.length||p.some(x=>!['commissioning','model','cadence'].includes(x)))return null;
  return {revision:raw.revision,settings:{modelRoute:saved,wakeIntervalHours:s.wakeIntervalHours,rotationEnabled:s.rotationEnabled,rotationContextRatio:s.rotationContextRatio},
    effective:{modelRoute:effective,lastRequestRoute:last,wakeIntervalHours:e.wakeIntervalHours},pending:p};
}
const selections=rows=>Array.isArray(rows)&&rows.length<=500&&rows.every(r=>text(r?.id)&&text(r?.name,512))?rows.map(({id,name})=>({id,name})):null;
function item(x){
  if(!id(x?.id)||!text(x.file,512)||!nat(x.bytes)||!nat(x.updatedAt)||!['proposed','reviewed','accepted','rejected'].includes(x.status)||!text(x.revision))return null;
  const {id:key,file,bytes,updatedAt,status,revision}=x;return {id:key,file,bytes,updatedAt,status,revision};
}
export function projectDreamingManage(input,raw){
  const command=input.command;
  if(['view','configure','retry-apply'].includes(command))return view(raw);
  if(command==='rotate'){
    const next=view(raw?.view);return next&&text(raw.from)&&text(raw.to)?{from:raw.from,to:raw.to,view:next}:null;
  }
  if(command==='models'){
    const k=input.model?'reasoningEfforts':input.provider?'models':'providers', rows=selections(raw?.[k]);
    if(!rows||input.model&&raw.defaultEffort!==null&&!text(raw.defaultEffort))return null;
    return {[k]:rows,...(input.model?{defaultEffort:raw.defaultEffort}:{})};
  }
  if(command==='candidates'){
    if(!nat(raw?.total)||!nat(raw.pending)||raw.nextCursor!==null&&!nat(raw.nextCursor)||!Array.isArray(raw.items)||raw.items.length>200)return null;
    const items=raw.items.map(item);return items.every(Boolean)?{total:raw.total,pending:raw.pending,nextCursor:raw.nextCursor,items}:null;
  }
  const row=item(raw?.item);
  return row&&row.id===input.id&&typeof raw.content==='string'&&Buffer.byteLength(raw.content)<=8192&&nat(raw.includedBytes)&&raw.includedBytes<=8192&&typeof raw.truncated==='boolean'&&raw.trusted===false
    ?{item:row,content:raw.content,includedBytes:raw.includedBytes,truncated:raw.truncated,trusted:false}:null;
}
const errors={
  400:['unsupported-manage-version','invalid-manage-command','confirmation-required','model-route-unavailable'],
  403:['control-denied'],404:['candidate-not-found'],409:['stale-revision','worker-busy','candidate-already-decided','commissioning-required','writer-held'],
  503:['catalog-unavailable','worker-state-unavailable','worker-operation-failed']
};
export const knownDreamingManageError=(status,code)=>errors[status]?.includes(code)===true;
