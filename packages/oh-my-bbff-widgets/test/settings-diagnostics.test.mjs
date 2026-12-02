import assert from 'node:assert/strict'
import {test} from 'node:test'
import {find,loadWidgetsClient,strings} from './support/client-harness.mjs'

test('settings diagnostics render a section without a module id',async t=>{
  const client=await loadWidgetsClient()
  t.after(()=>{for(const dispose of client.cleanups.reverse())dispose()})
  const remove=client.services.bbffUi.registerSettingsSection({id:'standalone',title:'Standalone settings',component:()=>null})
  t.after(remove)
  assert.deepEqual(client.warnings,[])
  const props={data:{display:{diagnosticsEnabled:true}},payload:{settings:{showDiagnostics:true}}}
  const tree=client.runtime.render(client.runtime.react.createElement(client.internals.EngineeringDiagnostics,props))
  assert.ok(find(tree,node=>node.props?.['data-root-diagnostics']==='true'))
  const metadata=find(tree,node=>node.props?.['data-diagnostic-metadata']==='true')
  assert.ok(metadata)
  assert.deepEqual(JSON.parse(strings(metadata).join('')).unattributedSettings,[{id:'standalone',title:'Standalone settings'}])
})
