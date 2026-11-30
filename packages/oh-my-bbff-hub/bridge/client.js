window.__ModuleLoader__.load({id:'oh-my-bbff-hub-bridge',factory:()=>({default:{
  name:'oh-my-bbff-hub-bridge',
  inject:['uiWorkspace'],
  apply(ctx){
    const url=new URL(window.location.href), ids=url.searchParams.getAll('bbff_session');
    if(ids.length!==1||!/^(?:session-|ses[-_])[\w-]{1,124}$/.test(ids[0]))return;
    ctx.uiWorkspace.openSession(ids[0]);
    url.searchParams.delete('bbff_session');
    window.history.replaceState(window.history.state,'',url);
  }
}})});
