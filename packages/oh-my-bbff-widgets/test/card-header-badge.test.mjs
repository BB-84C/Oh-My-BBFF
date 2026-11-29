// A card registered through `bbffUi.registerCard` can report a short header badge with
// `props.setBadge(value, options)`, the same seat the built-in "Team tasks" count uses.
// The root owns the header, so without this a module card could only show a count inside
// its body, where it disappears when the card is collapsed.
//
// The test renders the real client bundle's module-card chrome and drives the setter the
// way a module component would.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { find, loadWidgetsClient, strings } from './support/client-harness.mjs'

const MODULES = [{ id: 'demo', packageName: 'demo-pkg' }]
const DICTIONARIES = { 'demo-pkg/en': { hello: 'Hello' }, 'oh-my-bbff-widgets/en': {} }

async function mount(component) {
  const client = await loadWidgetsClient({ active: 'en', dictionaries: DICTIONARIES, modules: MODULES })
  const { ModuleCard } = client.internals
  assert.equal(typeof ModuleCard, 'function', 'the module-card chrome is one component')
  const h = client.runtime.react.createElement
  const entry = { id: 'demo/inbox', moduleId: 'demo', definition: { id: 'inbox', component } }
  const element = (current = entry) => h(ModuleCard, { entry: current, sessionId: 'session-1', title: h('button', { 'data-title': true }, 'Inbox') })
  return { client, h, entry, element, tree: client.runtime.render(element()) }
}
const head = (tree) => find(tree, (node) => node.props?.className === 'gb-card-head')
const badge = (tree) => find(tree, (node) => node.props?.['data-card-badge'] !== undefined)
const shown = (node) => node.props.children.filter((child) => child !== null)

test('a card that reports no badge renders the same header as before, and still gets its props', async () => {
  let received
  const { tree } = await mount(function Card(props) { received = props; return 'body' })
  assert.equal(shown(head(tree)).length, 1, 'the header holds only the title')
  assert.equal(shown(head(tree))[0].props.className, 'gb-card-title')
  assert.equal(badge(tree), null)
  assert.deepEqual(Object.keys(received).sort(), ['children', 'kit', 'moduleId', 'sessionId', 'setBadge', 't'])
  assert.equal(received.moduleId, 'demo')
  assert.equal(received.sessionId, 'session-1')
  assert.equal(received.t('hello'), 'Hello', 't stays bound to the module package')
  assert.equal(typeof received.setBadge, 'function')
  assert.ok(strings(find(tree, (node) => node.props?.className === 'gb-card-body')).includes('body'))
})

test('setBadge shows a count in the header, updates it, and removes it', async () => {
  let setBadge
  const { client, tree: first } = await mount(function Card(props) { setBadge = props.setBadge; return null })
  assert.equal(badge(first), null)

  let tree = client.runtime.act(() => setBadge(6, { tone: 'warning', title: '6 pending decisions' })).tree
  assert.equal(shown(head(tree)).length, 2, 'the badge sits beside the title')
  assert.equal(badge(tree).props.className, 'gb-badge', 'same badge the built-in cards use')
  assert.equal(badge(tree).props['data-card-badge'], 'demo/inbox')
  assert.equal(badge(tree).props['data-tone'], 'warning')
  assert.equal(badge(tree).props.title, '6 pending decisions')
  assert.deepEqual(strings(badge(tree)), ['6 pending decisions', '6'])

  tree = client.runtime.act(() => setBadge(0)).tree
  assert.deepEqual(shown(badge(tree)), ['0'], 'zero is a count, not "no badge"')
  assert.equal(badge(tree).props['data-tone'], 'default')
  assert.equal(badge(tree).props.title, undefined)

  tree = client.runtime.act(() => setBadge('2 new')).tree
  assert.deepEqual(shown(badge(tree)), ['2 new'])

  for (const empty of [null, undefined, '', '   ']) {
    client.runtime.act(() => setBadge(3))
    tree = client.runtime.act(() => setBadge(empty)).tree
    assert.equal(badge(tree), null, JSON.stringify(empty) + ' removes the badge')
  }
})

test('setBadge keeps the header safe: only short text, known tones, no re-render when unchanged', async () => {
  let setBadge
  const { client } = await mount(function Card(props) { setBadge = props.setBadge; return null })

  for (const invalid of [{ text: '6' }, ['6'], true, Number.NaN, Infinity, () => '6']) {
    assert.equal(badge(client.runtime.act(() => setBadge(invalid)).tree), null, 'ignored: ' + String(invalid))
  }
  let tree = client.runtime.act(() => setBadge('x'.repeat(80), { tone: 'sparkly', title: 7 })).tree
  assert.equal(shown(badge(tree))[0].length, 24, 'long text is clipped to the header seat')
  assert.ok(shown(badge(tree))[0].endsWith('…'))
  assert.equal(badge(tree).props['data-tone'], 'default', 'an unknown tone falls back')
  assert.equal(badge(tree).props.title, undefined, 'a non-text title is dropped')

  client.runtime.act(() => setBadge(4, { tone: 'info' }))
  setBadge(4, { tone: 'info' })
  assert.equal(client.runtime.dirty, false, 'reporting the same badge again changes nothing')
  setBadge(5, { tone: 'info' })
  assert.equal(client.runtime.dirty, true)
})

test('a re-registered card does not inherit the badge of the definition it replaced', async () => {
  let setBadge
  const { client, entry, element } = await mount(function Card(props) { setBadge = props.setBadge; return null })
  assert.equal(shown(badge(client.runtime.act(() => setBadge(9)).tree))[0], '9')
  const replaced = { ...entry, definition: { id: 'inbox', component: function Card() { return null } } }
  assert.equal(badge(client.runtime.render(element(replaced))), null)
})
