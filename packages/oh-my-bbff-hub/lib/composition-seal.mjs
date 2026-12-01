import {join} from 'node:path';
import {isMap,isScalar,isSeq,parseDocument} from 'yaml';
import {fingerprint} from './migrate-storages.mjs';

/** The native dump only composes installed packages and fixed files. It
 * does not mount plugins, evaluate expressions or need launcher PATH/keys. */
export function compositionEnvironment(home,env=process.env){
  const systemRoot=Object.entries(env).find(([k])=>k.toLowerCase()==='systemroot')?.[1];
  const temp=join(home,'hub','run');
  return {DSH_HOME:home,TEMP:temp,TMP:temp,...(systemRoot?{SystemRoot:systemRoot}:{})};
}

const keyOrder=([a],[b])=>a<b?-1:a>b?1:0;
const jsTag='tag:yaml.org,2002:js';
/** Type and tag are explicit so an expression never aliases a plain scalar
 * or a user object. Comments and quoted/plain presentation are not values. */
export function compositionDigest(text,facts,{custodyRows=[]}={}){
  const doc=parseDocument(text,{strict:true,uniqueKeys:true,customTags:tags=>[...tags,{tag:jsTag,resolve:s=>s}]});
  if(doc.errors.length||doc.warnings.length||!isSeq(doc.contents))throw Error('Invalid native composition YAML.');
  const packages=new Set();
  const value=node=>{
    if(!node)return ['scalar',null];
    if(node.anchor)throw Error('Unexpected YAML anchor in native composition.');
    if(node.tag){if(node.tag!==jsTag||!isScalar(node)||typeof node.value!=='string')throw Error('Unexpected native composition tag.');return ['js',node.value];}
    if(isScalar(node)){
      if(node.value!==null&&!['string','number','boolean'].includes(typeof node.value)||typeof node.value==='number'&&!Number.isFinite(node.value))throw Error('Invalid native composition scalar.');
      return ['scalar',node.value];
    }
    if(isMap(node))return ['map',node.items.map(({key,value:v})=>{
      if(!isScalar(key)||key.anchor||key.tag||typeof key.value!=='string')throw Error('Invalid native composition key.');
      return [key.value,value(v)];
    }).sort(keyOrder)];
    if(isSeq(node))return ['seq',node.items.map(value)];
    throw Error('Unsupported native composition node.');
  };
  for(const row of doc.contents.items){
    if(!isMap(row))throw Error('Native composition row is not a mapping.');
    const name=row.get('name');
    if(typeof name==='string'&&!name.startsWith('.')&&!name.startsWith('/'))packages.add(name.split('/').slice(0,name.startsWith('@')?2:1).join('/'));
    // These precise UI preferences have a separate byte-attested plan. Their
    // transfer does not excuse changes to the row, plugin, or other config.
    const allow=custodyRows.find(r=>r.id===row.get('id')), config=row.get('config',true);
    if(allow&&isMap(config)){
      for(const k of Object.keys(allow.config))config.delete(k);
      if(!config.items.length)row.delete('config');
    }
  }
  const {versions,...rest}=facts;
  return fingerprint({version:1,rows:value(doc.contents),...rest,plugins:[...packages].sort().map(id=>[id,versions[id]??null])});
}
