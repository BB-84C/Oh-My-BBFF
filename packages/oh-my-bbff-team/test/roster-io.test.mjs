import assert from 'node:assert/strict'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { execFileSync } from 'node:child_process'
import { dirname, join, resolve, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { createBindingStore } from '../lib/bindings.js'
import { loadCatalog } from '../lib/catalog.js'
import { createLedger } from '../lib/ledger.js'
import { createTeamOps } from '../lib/team-ops.js'
import { createTree } from '../lib/tree.js'
import { readTeamSettings } from '../lib/team-settings.js'

const scratch = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../.dsh/artifacts/team-roster-io')
const names = ['bindings.json', 'settings.json', 'report-checkpoints.json', 'roles.json']

test('150-member roster performs one filesystem validation per store and sees a peer commit next time', async t => {
  fs.mkdirSync(scratch, { recursive: true })
  const home = fs.mkdtempSync(join(scratch,'roster-'))
  const data = join(home, 'oh-my-bbff-team');fs.mkdirSync(data)
  const root = { id:'root', status:'idle', session:{ header:{id:'root',version:4},seq:1 } }
  const members = Array.from({length:150},(_,i)=>({id:'member-'+i,name:'member-'+i,mode:'continuable',createdAt:1}))
  const bindingFile=join(data,names[0]), reportFile=join(data,names[2])
  fs.writeFileSync(bindingFile,JSON.stringify({version:1,bindings:Object.fromEntries(members.map(({id})=>[id,{sessionId:id,role:'fixer',kind:'member',ownerId:'root'}]))}))
  fs.writeFileSync(join(data,names[1]),JSON.stringify({rosterWaitMs:0,reportExcerptChars:100}))
  fs.writeFileSync(reportFile,JSON.stringify({version:1,reports:Object.fromEntries(members.map(({id})=>[id,{identity:{id},seq:1,revision:null,report:{text:'fixture report',limit:100,totalChars:14,truncated:false},timestamp:'2026-01-01T00:00:00.000Z'}]))}))
  fs.writeFileSync(join(data,names[3]),JSON.stringify({roles:[]}))
  const ledger=createLedger(), bindings=createBindingStore(bindingFile), settings=()=>readTeamSettings({home})
  for(const {id} of members)ledger.note(id,{revision:'fixture',lastTurn:{kind:'completed'},lastEventAt:1})
  const get=key=>({agents:{get:id=>id==='root'?root:undefined},agentTeams:{isEnabled:()=>true},sessionProjections:{snapshot:()=>({values:{subagentCatalog:members}})},subagents:{rootOf:()=>root,namesOf:()=>({self:'lead'})}}[key])
  const tree=createTree(get,{ledger,bindings,getSettings:settings})
  const ops=createTeamOps({get},{bindings,getCatalog:()=>loadCatalog({home}),getTeamSettings:settings,tree,reportFile,getEnforcementStatus:id=>{bindings.get(id);settings();return {state:'missing'}}})
  t.after(async()=>{await ops.dispose();tree.dispose();ledger.close();assert.match(relative(scratch,home),/^roster-[a-z0-9]+$/i);fs.rmSync(home,{recursive:true})})
  const fileIndex=new Map(names.map(name=>[join(data,name),name])), originals={}, calls={}
  for(const fn of ['statSync','readFileSync','existsSync']){
    originals[fn]=fs[fn]
    fs[fn]=function(file,...rest){const name=fileIndex.get(file);if(name)(calls[name]??={})[fn]=(calls[name][fn]??0)+1;return originals[fn].call(this,file,...rest)}
  }
  syncBuiltinESMExports()
  try {
    const roster=await ops.roster(root)
    assert.equal(roster.members.length,150)
    assert.equal(roster.members[0].lastReport,'fixture report')
    console.log('roster file operations: '+JSON.stringify(calls))
    for(const name of names){
      assert.ok((calls[name]?.statSync||0)+(calls[name]?.existsSync||0)<=1,'more than one metadata open: '+name)
      assert.ok((calls[name]?.readFileSync||0)<=1,'more than one content open: '+name)
    }
    // Independent process runs the actual SDK-locked fresh binding mutation.
    const url=new URL('../lib/bindings.js',import.meta.url).href
    execFileSync(process.execPath,['--input-type=module','-e',`import {createBindingStore} from ${JSON.stringify(url)}; await createBindingStore(process.argv[1]).set('member-0',{role:'writer',kind:'member',ownerId:'root'})`,bindingFile],{windowsHide:true,stdio:'ignore',timeout:5000})
    assert.equal((await ops.roster(root)).members[0].role,'writer')
  } finally {for(const [fn,impl] of Object.entries(originals))fs[fn]=impl;syncBuiltinESMExports()}
})
