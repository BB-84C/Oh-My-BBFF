param(
  [Parameter(Mandatory)][ValidatePattern('^[0-9a-f]{40}$')][string]$Commit,
  [Parameter(Mandatory)][string]$Payload,
  [Parameter(Mandatory)][string]$Evidence,
  [Parameter(Mandatory)][string]$SharedCache,
  [switch]$AllowWindowsDoorWait,[switch]$AllowDarwinRelease,[switch]$HubResumeCandidate
)
$ErrorActionPreference='Stop'
$repo=(Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$workspace=(Split-Path -Parent $repo)
$area=Join-Path $workspace '.dsh\artifacts\hub-gate-hygiene'
$run=(Resolve-Path -LiteralPath $Payload).Path
$Evidence=(Resolve-Path -LiteralPath $Evidence).Path
$parent=Split-Path -Parent $run
if((Split-Path -Parent $parent) -cne $area -or (Split-Path -Leaf $run) -cne 'payload' -or $Evidence -cne (Join-Path $parent 'evidence') -or !(Test-Path -LiteralPath (Join-Path $parent '.run.lock') -PathType Leaf)){throw 'Run via node scripts/hub-win-gate.mjs; expected owned fixture paths'}
if($SharedCache -cne (Join-Path $workspace '.dsh\artifacts\_shared-cache\hub-gate')){throw 'Unexpected shared cache path'}
$dsh=Join-Path $env:APPDATA 'npm/node_modules/@deepseek-ai/dsh/lib/bin.js'
if(!(Test-Path -LiteralPath $dsh -PathType Leaf)){throw 'Native DSH is unavailable'}
foreach($d in @('tmp','trap','source','canonical','native')){New-Item -ItemType Directory -Path (Join-Path $run $d)|Out-Null}
$env:TEMP=Join-Path $run 'tmp';$env:TMP=$env:TEMP;$env:TMPDIR=$env:TEMP
$env:npm_config_cache=Join-Path $SharedCache 'npm'; $env:npm_config_store_dir=Join-Path $SharedCache 'pnpm'
$env:NODE_COMPILE_CACHE=Join-Path $run 'compile-cache';$env:NO_UPDATE_NOTIFIER='1';$env:PYTHONUTF8='1';$env:PYTHONDONTWRITEBYTECODE='1'
$pkg='packages/oh-my-bbff-hub';$tar=Join-Path $run 'source.tar'
$archivePaths=@($pkg,'packages/oh-my-bbff-sdk','packages/oh-my-bbff-team','packages/oh-my-bbff-memory/interactive.patch.yml','packages/oh-my-bbff-memory/dreaming.patch.yml','packages/oh-my-bbff-widgets/lib/deep-link.js','packages/oh-my-bbff-widgets/lib/workspace-routing.js','packages/oh-my-bbff-widgets/test/fixtures/hub-open-wire.json')
& git -c core.autocrlf=false -C $repo archive --format=tar --output=$tar $Commit -- @archivePaths
if($LASTEXITCODE){throw 'Archive failed'}
& tar.exe -xf $tar -C (Join-Path $run 'source'); if($LASTEXITCODE){throw 'Extract failed'}
$src=Join-Path (Join-Path $run 'source') $pkg
$base='52ff960fd57b857bc5ec77d6b9f2c7b5b24a6378'
$v1=(& git -C $repo show "${base}:$pkg/lib/door-files.mjs") -join "`n"
if($LASTEXITCODE -or $v1 -notmatch '(?s)const closure=\[(.*?)\]'){throw 'Historical Door closure unavailable'}
$closure=@([regex]::Matches($Matches[1],"'([^']+)'") | ForEach-Object { "$pkg/"+$_.Groups[1].Value })
if($closure.Count -ne 17){throw 'Historical Door closure count drift'}
$extra=@('lib/door-files.mjs','lib/door-files-v2.mjs','lib/door-runtime-v2.mjs','lib/door-route-reader-v2.mjs'|ForEach-Object {"$pkg/$_"})
$expected=262
$linuxTests=Join-Path $src 'test/linux-platform.test.mjs'
if(Test-Path $linuxTests){$expected+=@(Select-String -LiteralPath $linuxTests -Pattern '^test\(').Count}
if(Select-String -LiteralPath (Join-Path $src 'test/cutover-native-chain.test.mjs') -SimpleMatch "test('native Option B repeats after Undo"){$expected++}
$managed=Join-Path $src 'test/managed.test.mjs'
foreach($test in @("test('Linux Door rejects a wrong service ID","test('Linux CLI status reports a Door refusal")){
 if(Select-String -LiteralPath $managed -SimpleMatch $test){$expected++}
}
foreach($suite in @(Get-ChildItem -LiteralPath (Join-Path $src 'test') -Filter 'darwin-*.test.mjs' -File)){
 $expected+=@(Select-String -LiteralPath $suite.FullName -Pattern '^test\(').Count
 if($suite.Name -ceq 'darwin-door-ack.test.mjs'){
   $cases=@(Select-String -LiteralPath $suite.FullName -SimpleMatch 'test(`Door publish fence (').Count
   $matrix=@(Select-String -LiteralPath $suite.FullName -SimpleMatch "[undefined,'darwin']").Count
   if($cases -ne 2 -or $matrix -ne 1){throw 'Unexpected Door publication matrix cardinality'}
   $expected+=2*$cases
 }
}
$manifest=Get-Content -Raw -LiteralPath (Join-Path $src 'package.json') | ConvertFrom-Json
if($HubResumeCandidate){
  if($manifest.version -notin @('0.9.1','0.9.2','0.9.3','0.9.4') -or !(Select-String -LiteralPath (Join-Path $src 'test/remote.test.mjs') -SimpleMatch "test('remote document resume")){throw 'Expected exact resume candidate and test'}
  $expected++
  if($manifest.version -in @('0.9.2','0.9.3','0.9.4')){if(!(Select-String -LiteralPath (Join-Path $src 'test/model-startup.test.mjs') -SimpleMatch "test('the shared role notice tracks")){throw 'Missing new model notice test'};$expected++}
}
if($manifest.version -in @('0.9.3','0.9.4')){$expected+=4}
if(Test-Path -LiteralPath (Join-Path $src 'test/public-ports.test.mjs')){$expected+=6}
if(Select-String -LiteralPath (Join-Path $src 'test/profile-lineage.test.mjs') -SimpleMatch "test('prepareCreate reserves the first free Hub port"){$expected+=2}
if(Test-Path -LiteralPath (Join-Path $src 'test/workspace-review.test.mjs')){$expected+=5}
if(Select-String -LiteralPath (Join-Path $src 'test/workspace-move-controller.test.mjs') -SimpleMatch "test('a fresh-target Move with native outputs but no rule commit"){$expected++}
if(Select-String -LiteralPath (Join-Path $src 'test/cutover-native-chain.test.mjs') -SimpleMatch 'for(const kept of [false,true])test(`partitioned live Hub adopts'){$expected++}
if(Select-String -LiteralPath (Join-Path $src 'test/model-startup.test.mjs') -SimpleMatch "test('unknown or invalid instance release never guesses"){$expected+=5}
if($manifest.name -cne 'oh-my-bbff-hub' -or $manifest.version -notin @('0.8.13','0.9.0','0.9.1','0.9.2','0.9.3','0.9.4')){throw 'Unexpected candidate package identity'}
$tgz="oh-my-bbff-hub-$($manifest.version).tgz"
$oldLock=((git -C $repo show "${base}:$pkg/package-lock.json") -join "`n")|ConvertFrom-Json -AsHashtable
$newLock=(Get-Content -LiteralPath (Join-Path $src 'package-lock.json') -Raw)|ConvertFrom-Json -AsHashtable
$os=$newLock.packages[''].os -join ',';if($AllowDarwinRelease){if($os -cne 'win32,linux,darwin' -or ($manifest.os -join ',') -cne $os){throw 'Expected final Darwin metadata in manifest and lockfile'}}elseif($os -notin @('win32','win32,linux')){throw 'Unexpected candidate platform list'}
if($newLock.version -cne $manifest.version -or $newLock.packages[''].version -cne $manifest.version){throw 'Lockfile root version does not match package'}
$newLock.version=$oldLock.version
$newLock.packages[''].version=$oldLock.packages[''].version
$newLock.packages[''].os=$oldLock.packages[''].os
if(($newLock|ConvertTo-Json -Depth 100 -Compress) -cne ($oldLock|ConvertTo-Json -Depth 100 -Compress)){throw 'Windows Door lockfile dependencies or bytes pin metadata changed'}
$accepted=@()
if($AllowWindowsDoorWait){
  $frozen='42d2f542d603354e6bb283723c9b3e3a033d7d95'
  if($HubResumeCandidate){$ref=if($manifest.version -in @('0.9.3','0.9.4')){'refs/heads/hub-0.9.3-profile-recovery'}elseif($manifest.version -ceq '0.9.2'){'refs/heads/hub-0.9.2-role-notices'}else{'refs/heads/hub-0.9.1-pair-resume'};if((git -C $repo rev-parse $ref) -cne $Commit){throw 'Wrong local resume candidate ref'}; git -C $repo diff --exit-code 4075cb88378c355e97712c5ce8e56319222bea97 $Commit -- @closure @extra; if($LASTEXITCODE){throw 'Hub-only resume changed the frozen Door'}}elseif($AllowDarwinRelease -and (git -C $repo rev-parse refs/heads/main) -cne $Commit){if((git -C $repo rev-parse refs/heads/hub-macos-release-finalization) -cne $Commit -or (git -C $repo rev-parse "$Commit^") -cne (git -C $repo rev-parse refs/heads/main)){throw 'The unmerged release draft must be the exact direct child of local main'}}elseif((git -C $repo rev-parse refs/heads/main) -cne $Commit){throw 'Run the approved Door release gate at exact main HEAD'}
  & git -C $repo diff --exit-code $base $frozen -- @closure @extra
  if($LASTEXITCODE){throw 'Pre-option frozen Door files changed'}
  $accepted=@('lib/door-runtime.mjs','lib/door-runtime-v2.mjs','lib/native-route.mjs','lib/remote/door-gate.mjs'|ForEach-Object {"$pkg/$_"})
  $actual=@(git -C $repo diff --name-only $frozen $Commit -- @closure @extra)
  if($LASTEXITCODE -or @(Compare-Object $actual $accepted).Count){throw 'Unexpected Door file delta'}
}else{
  & git -C $repo diff --exit-code $base $Commit -- @closure @extra
  if($LASTEXITCODE){throw 'Windows Door source/dependency metadata changed'}
}
if($manifest.dependencies.koffi -cne '3.1.1' -or $manifest.dependencies.yaml -cne '2.9.1'){throw 'Windows dependencies changed'}
$arch=(& node.exe -p 'process.arch').Trim()
$depDir=Join-Path (Join-Path $repo $pkg) 'node_modules';$outMod=Join-Path $src 'node_modules'
$depProof=@{}
foreach($dependency in @('yaml','koffi',"@koromix/koffi-win32-$arch")){
 $from=(Resolve-Path -LiteralPath (Join-Path $depDir $dependency)).Path
 $to=Join-Path $outMod $dependency
 New-Item -ItemType Directory -Path (Split-Path -Parent $to) -Force|Out-Null
 Copy-Item -Recurse -LiteralPath $from -Destination $to
 $rows=@(Get-ChildItem -Recurse -File -LiteralPath $from|ForEach-Object {$rel=[IO.Path]::GetRelativePath($from,$_.FullName);$a=(Get-FileHash -LiteralPath $_.FullName).Hash;$b=(Get-FileHash -LiteralPath (Join-Path $to $rel)).Hash;if($a -cne $b){throw 'Copied Windows dependency changed'};"$rel $a"})
 $depProof[$dependency]=@($rows|Sort-Object)
}
$depProof | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $Evidence 'dependencies.json')
$trap=Join-Path $run 'trap'
$trapFixture=$env:BBFF_GATE_TAILSCALE_FIXTURE
if(!$trapFixture -or ![IO.Path]::IsPathFullyQualified($trapFixture) -or !(Test-Path -LiteralPath $trapFixture -PathType Leaf)){throw 'Set BBFF_GATE_TAILSCALE_FIXTURE to the reviewed synthetic Tailscale test executable.'}
Copy-Item -LiteralPath $trapFixture -Destination (Join-Path $trap 'tailscale.exe')
$env:DSH_HUB_TRAP_DIR=$trap;$env:PATH="$trap;$env:PATH"
& node.exe -e "const r=require('node:child_process').spawnSync('tailscale',['--positive-control'],{windowsHide:true});if(r.status!==197)process.exit(1)"
if($LASTEXITCODE -or !(Test-Path -LiteralPath (Join-Path $trap 'positive.txt'))){throw 'Missing Tailscale positive control'}
$beforeC=@(Get-ChildItem -Force -LiteralPath 'C:\' -Name);$beforeD=@(Get-ChildItem -Force -LiteralPath 'D:\' -Name)
$env:DSH_HUB_NATIVE_TEST_ENTRY=(Resolve-Path -LiteralPath $dsh).Path
$env:DSH_HUB_NATIVE_TEST_SCRATCH=Join-Path $run 'native-scratch'
$tap=Join-Path $Evidence 'native-suite.tap'
$native=Join-Path $run 'native';$canonical=Join-Path $run 'canonical'
Push-Location -LiteralPath $src
try{
 Set-Content -LiteralPath (Join-Path $run 'native-started') -Value 'native fixture admission'
 & node.exe test/native-suite-job.mjs (Join-Path $Evidence 'job-residue.json') --test --test-concurrency=1 --test-reporter=tap 'test/*.test.mjs' *> $tap
 $rc=$LASTEXITCODE
 $residue=Join-Path $run 'external-residue.json'
 & node.exe test/native-suite-residue.mjs $run $residue
 $custody=$LASTEXITCODE
 if(Test-Path -LiteralPath $residue){Copy-Item -LiteralPath $residue -Destination (Join-Path $Evidence 'external-residue.json')}
 if(!$custody){Set-Content -LiteralPath (Join-Path $run 'native-closed') -Value 'residue verified'}
 if($custody -or $rc){throw "Native suite or fixture custody failed. See $tap"}
 if(!(Select-String -LiteralPath $tap -Pattern ('^# pass '+$expected+'$')) -or !(Select-String -LiteralPath $tap -Pattern '^# fail 0$') -or !(Select-String -LiteralPath $tap -Pattern '^# skipped 0$')){throw 'Prior exact suite did not all run and pass'}
 & npm.cmd pack --offline --ignore-scripts --json --pack-destination $native *> (Join-Path $Evidence 'native-pack.json')
 if($LASTEXITCODE){throw 'Native pack failed'}
}finally{Pop-Location}
Push-Location -LiteralPath $repo
try{
 & npm.cmd run release:pack -- hub $Commit $canonical *> (Join-Path $Evidence 'canonical-pack.log'); if($LASTEXITCODE){throw 'Canonical pack failed'}
 & npm.cmd run release:verify -- hub $Commit (Join-Path $canonical $tgz) *> (Join-Path $Evidence 'canonical-verify.log'); if($LASTEXITCODE){throw 'Canonical verify failed'}
}finally{Pop-Location}
$a=(Get-FileHash -LiteralPath (Join-Path $native $tgz)).Hash.ToLowerInvariant()
$b=(Get-FileHash -LiteralPath (Join-Path $canonical $tgz)).Hash.ToLowerInvariant()
$trapHit=Test-Path -LiteralPath (Join-Path $trap 'invoked.txt')
$c=@(Compare-Object $beforeC @(Get-ChildItem -Force -LiteralPath 'C:\' -Name)); $d=@(Compare-Object $beforeD @(Get-ChildItem -Force -LiteralPath 'D:\' -Name))
@{commit=$Commit;caseCount=$expected;failures=0;skipped=0;doorClosure=$closure.Count;doorExtra=$extra.Count;doorSourceDiffEmpty=$accepted.Count -eq 0;approvedDoorDelta=$accepted;archiveSha=$b;nativeArchiveEqual=$a -ceq $b;positiveTrap=$true;trapInvoked=$trapHit;driveDeltaC=$c;driveDeltaD=$d} | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $Evidence 'gate.json')
if($a -cne $b -or $trapHit -or $c.Count -or $d.Count){throw 'Archive/trap/root invariants failed'}
