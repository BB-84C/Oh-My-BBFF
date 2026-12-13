// Replace the intermediate document rather than leaving a history entry that
// iOS could restore. The target also carries a server-checked one-shot marker.
const next=document.getElementById('resume');
if(next)location.replace(next.href);
else addEventListener('pageshow',event=>{if(event.persisted)location.reload();});
