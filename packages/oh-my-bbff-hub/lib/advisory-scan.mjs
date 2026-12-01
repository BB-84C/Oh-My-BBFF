export function advisoryScan(sample,{now=Date.now,interval=300_000}={}){
  let latest=null, last=-Infinity, inFlight=null, failed=false;
  const stale=()=>failed||!latest||now()-latest.at>interval;
  const value=()=>stale()?null:latest.value;
  function read(){
    if(inFlight)return inFlight;
    if(now()-last<interval)return Promise.resolve(value());
    last=now();
    inFlight=Promise.resolve().then(sample).then(value=>{latest={value,at:now()};failed=false;return value;},error=>{failed=true;throw error;}).finally(()=>inFlight=null);
    return inFlight;
  }
  return {read,status:()=>({stale:stale(),checkedAt:latest?.at??null}),value};
}
