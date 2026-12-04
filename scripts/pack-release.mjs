#!/usr/bin/env node
/** Pack canonical committed BBFF bytes, or verify an existing archive against the same Git tree. */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants, copyFileSync, createReadStream, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { gunzipSync, gzipSync } from 'node:zlib'
import { basename, dirname, extname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const repo = realpathSync(fileURLToPath(new URL('..', import.meta.url)))
const packages = new Map(['memory', 'team', 'widgets', 'superpowers', 'sdk', 'hub', 'hub-admin', 'umbrella', 'root'].map(name => [name, name==='root' ? '.' : `packages/oh-my-bbff${name==='umbrella'?'':'-'+name}`]))
const run = (exe, args, { cwd = repo, input, env = process.env } = {}) => {
  const result = spawnSync(exe, args, { cwd, env, input, windowsHide: true, timeout: 120_000, maxBuffer: 32*1024*1024 })
  if (result.status !== 0) throw Error(`${exe} ${args[0]} failed: ${result.error?.message ?? result.stderr?.toString('utf8').trim() ?? result.status}`)
  return result.stdout
}
const git = (args, options) => run('git', args, options)
const lines = bytes => bytes.toString('utf8').split(/\r?\n/).filter(Boolean)
const memberPath = name => {
  const parts = name.split('/')
  assert.ok(parts.length > 1 && parts[0] === 'package' && parts.every(p => p && p !== '.' && p !== '..' && !/[\x00-\x1f\\:]/.test(p)), 'invalid package member path')
  return parts.slice(1).join('/')
}
async function digest(path) {
  const hash = createHash('sha256')
  for await (const bytes of createReadStream(path)) hash.update(bytes)
  return hash.digest('hex')
}
function committedTree(commit, directory) {
  const output = git(['ls-tree', '-r', '-z', commit, ...(directory==='.'?[]:['--', directory])]).toString('utf8')
  const prefix = directory==='.'?'':directory+'/'
  return new Map(output.split('\0').filter(Boolean).map(row => {
    const match = /^(\d+) (\w+) ([a-f0-9]+)\t(.+)$/s.exec(row)
    assert.ok(match && match[4].startsWith(prefix), 'invalid Git tree entry')
    return [match[4].slice(prefix.length), { mode: match[1], kind: match[2], oid: match[3] }]
  }))
}
// npm's portable gzip and tar wire format, with regular modes taken from Git
// instead of the extraction umask or the working filesystem. Preserve npm's
// member order, names and payloads, including its optional PAX path records.
function canonicalArchive(archive, files, tree, normalize) {
  const compressed = readFileSync(archive)
  const tar = gunzipSync(compressed, { maxOutputLength: 64 * 1024 * 1024 })
  const fixedTime = 499162500 // npm's portable epoch: 1985-10-26T08:15:00Z
  const octal = bytes => {
    const digits = bytes.toString('ascii').replace(/[\x00 ]+$/g, '')
    assert.match(digits, /^[0-7]+$/, 'unexpected npm tar numeric field')
    return Number.parseInt(digits, 8)
  }
  const zero = bytes => bytes.every(byte => byte === 0)
  const padded = n => Math.ceil(n / 512) * 512
  let offset = 0, member = 0
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512)
    if (zero(header)) break
    const size = octal(header.subarray(124, 136))
    const next = offset + 512 + padded(size)
    assert.ok(next <= tar.length && zero(tar.subarray(offset + 512 + size, next)), 'invalid npm tar member padding')
    const type = header[156]
    if (type === 0x30 || type === 0) {
      const file = files[member++], entry = tree.get(file)
      assert.ok(entry, 'npm tar member layout differs from the verified file list')
      const mode = entry.mode === '100755' ? '000755 \0' : '000644 \0'
      if (!header.subarray(100,108).equals(Buffer.from(mode))) {
        assert.ok(normalize, 'noncanonical npm tar member mode: '+file)
        header.write(mode, 100, 8, 'ascii')
        header.fill(0x20, 148, 156)
        const checksum = header.reduce((sum, byte) => sum + byte, 0)
        header.write(checksum.toString(8).padStart(6, '0')+' \0', 148, 8, 'ascii')
      }
      assert.equal(octal(header.subarray(136,148)), fixedTime, 'noncanonical npm tar member timestamp')
      assert.ok(zero(header.subarray(108,124)) && zero(header.subarray(265,329)), 'noncanonical npm tar member owner')
    } else {
      assert.equal(type, 0x78, 'unexpected npm tar metadata type')
    }
    offset = next
  }
  assert.ok(member === files.length && tar.length-offset === 1024 && zero(tar.subarray(offset)), 'noncanonical npm tar archive terminator')
  const canonical = gzipSync(tar, { level: 9 })
  canonical[9] = 255 // RFC 1952: unknown OS, matching npm portable gzip
  if (normalize) return canonical
  assert.ok(compressed.equals(canonical), 'noncanonical npm archive compression or gzip metadata')
}
async function verify(archive, tree, scratch, { normalize = false } = {}) {
  const sealed = join(scratch, 'checked.tgz'), members = join(scratch, 'members')
  copyFileSync(archive,sealed,constants.COPYFILE_EXCL)
  const names = lines(run('tar',['-tzf',sealed])), long = lines(run('tar',['-tvzf',sealed]))
  assert.ok(names.length > 0 && names.length === long.length, 'invalid archive member list')
  const decoded = new Map()
  for (const [index, name] of names.entries()) {
    assert.ok(long[index].startsWith('-'), 'release archives may ship regular files only')
    const relativeName = memberPath(name), entry = tree.get(relativeName)
    assert.ok(!decoded.has(relativeName), 'duplicate package member: ' + name)
    assert.ok(entry?.kind === 'blob' && ['100644','100755'].includes(entry.mode), 'not a committed regular blob: ' + name)
    decoded.set(relativeName,entry.oid)
  }
  assert.ok(decoded.has('package.json'), 'no package manifest in the archive')
  mkdirSync(members)
  run('tar',['-xzf',sealed,'-C',members])
  const files = [...decoded.keys()]
  // npm-packlist's portable order: extension, basename, then relative path.
  const compareName = (a,b) => extname(a).toLowerCase().localeCompare(extname(b).toLowerCase(),'en') ||
    basename(a).toLowerCase().localeCompare(basename(b).toLowerCase(),'en') || a.localeCompare(b,'en')
  assert.ok(files.every((file,index) => index === 0 || compareName(files[index-1],file) <= 0), 'noncanonical npm tar member order')
  // Hash raw archive bytes without Git path filters. --stdin-paths batches them in one process.
  const hashes = lines(git(['hash-object','--no-filters','--stdin-paths'], { input: files.map(f => join(members,'package',f)+'\n').join('') }))
  assert.equal(hashes.length,files.length,'Git did not hash the complete package')
  const mismatches = files.filter((f,i) => hashes[i] !== decoded.get(f))
  assert.equal(mismatches.length,0,`Packaged bytes differ from committed blobs (${mismatches.length}): ${mismatches.slice(0,8).join(', ')}`)
  assert.equal(await digest(archive),await digest(sealed),'Archive changed during verification')
  const canonical = canonicalArchive(sealed, files, tree, normalize)
  if (canonical) {
    // The writable input in pack mode is the original npm pack in our scratch.
    writeFileSync(archive, canonical)
  }
  const sha256 = await digest(archive)
  const manifest = JSON.parse(readFileSync(join(members,'package','package.json'),'utf8'))
  return { name:manifest.name, version:manifest.version, files:files.length, sha256 }
}
async function main([mode, selection, ref, destination, ...extra]) {
  assert.ok(['pack','verify'].includes(mode) && packages.has(selection) && typeof ref==='string' && !ref.startsWith('-') && destination && isAbsolute(destination) && !extra.length,
    'Usage: npm run release:pack -- <'+[...packages.keys()].join('|')+'> <commit> <absolute artifact directory>, or npm run release:verify -- <package> <commit> <absolute tgz>')
  const commit = git(['rev-parse','--verify','--end-of-options',ref+'^{commit}']).toString('utf8').trim()
  assert.match(commit,/^[a-f0-9]{40,64}$/)
  const directory = packages.get(selection), tree = committedTree(commit,directory)
  const output = realpathSync(mode==='pack'?destination:dirname(destination))
  assert.ok(statSync(output).isDirectory() && output!==parse(output).root && output!==repo, 'Choose a dedicated artifact directory, not a drive or source root')
  const scratch = mkdtempSync(join(output,'.bbff-exact-'))
  try {
    if (mode === 'verify') {
      const a = realpathSync(destination)
      assert.ok(statSync(a).isFile(), 'not an archive file')
      console.log(JSON.stringify({ ...await verify(a,tree,scratch), commit, package:selection, archive:a }))
      return
    }
    // The root pack archives only root files, since nested packages are not shipped by that manifest.
    const source = join(scratch,'source'), arc = join(scratch,'source.tar'), tmp = join(scratch,'tmp'), cache = join(scratch,'cache')
    const rootFiles = directory==='.'?[...tree.keys()].filter(name=>!name.includes('/')):[]
    for (const [name,row] of tree) if(directory!=='.'||rootFiles.includes(name)) assert.ok(row.kind==='blob'&&['100644','100755'].includes(row.mode),'source contains unsupported entry: '+name)
    mkdirSync(source);mkdirSync(tmp);mkdirSync(cache)
    git(['-c','core.autocrlf=false','archive','--format=tar','-o',arc,commit,'--',...(directory==='.'?rootFiles:[directory])])
    run('tar',['-xf',arc,'-C',source])
    const location=join(source,directory), npm=process.env.npm_execpath
    assert.ok(npm&&isAbsolute(npm),'Use npm run release:pack so npm provides its exact CLI path')
    const packEnv = {...process.env,TEMP:tmp,TMP:tmp,TMPDIR:tmp,npm_config_cache:cache,NO_UPDATE_NOTIFIER:'1'}
    assert.equal(run(process.execPath,[npm,'--version'],{cwd:location,env:packEnv}).toString('utf8').trim(),'11.19.1','Use npm 11.19.1 for reproducible npm package selection')
    const metadata=JSON.parse(run(process.execPath,[npm,'pack','--ignore-scripts','--offline','--json','--pack-destination',scratch],{cwd:location,env:packEnv}).toString('utf8'))
    assert.equal(metadata.length,1)
    const { filename }=metadata[0]
    assert.ok(typeof filename==='string'&&filename===basename(filename)&&filename.endsWith('.tgz'))
    const packed=join(scratch,filename), result=await verify(packed,tree,scratch,{normalize:true}), archive=join(output,filename)
    copyFileSync(packed,archive,constants.COPYFILE_EXCL)
    assert.equal(await digest(archive),result.sha256)
    console.log(JSON.stringify({...result,commit,package:selection,archive}))
  } finally {
    const target=realpathSync(scratch), child=relative(output,target)
    assert.ok(child.startsWith('.bbff-exact-')&&!child.includes(sep)&&dirname(target)===output,'scratch cleanup escaped its chosen output directory')
    rmSync(target,{recursive:true,force:true})
  }
}
main(process.argv.slice(2)).catch(error=>{console.error(error.message);process.exitCode=1})
