import {nativeProfileRunner} from './profiles.mjs';
import {isAbsolute} from 'node:path';
const [home,entry]=process.argv.slice(2);
function facts(e){return {message:String(e?.message??'Native profile operation failed').slice(0,2048),
  ...Object.fromEntries(['code','status','partial','step','startDetail','rowIds'].filter(k=>Object.hasOwn(e??{},k)).map(k=>[k,e[k]]))};}
try{
  const chunks=[];let size=0;
  for await(const chunk of process.stdin){if((size+=chunk.length)>2*1024*1024)throw Error('Native profile input too large');chunks.push(chunk);}
  const argv=JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if(!isAbsolute(home??'')||!Array.isArray(argv)||!argv.every(x=>typeof x==='string'))throw Error('Invalid native profile worker input');
  const value=await nativeProfileRunner({home,entry:entry||undefined})(argv);
  console.log(JSON.stringify({ok:true,value}));
}catch(e){console.log(JSON.stringify({ok:false,error:{...facts(e),...(e?.cause?{cause:facts(e.cause)}:{})}}));}
