#!/bin/sh
# UNTESTED slice-4 draft: render a user-service definition for review only.
# No install/start/stop/load is performed. Non-Windows process support is pending.
set -eu
if [ "$#" -ne 5 ]; then
  echo 'Usage: sh service.sh darwin|linux <absolute node> <absolute hub CLI> <absolute resolved DSH_HOME> <port>' >&2
  exit 2
fi
node_bin=$2
case "$node_bin" in /*) ;; *) echo 'Absolute Node path required' >&2; exit 2;; esac
exec "$node_bin" --input-type=module - "$@" <<'NODE'
import {isAbsolute,parse} from 'node:path';
const [platform,exe,cli,home,port]=process.argv.slice(2);
if (![exe,cli,home].every(x=>isAbsolute(x)&&!/\p{Cc}/u.test(x)&&parse(x).root!==x)||!/^\d{1,5}$/.test(port)||+port===0||+port>65535)throw Error('Invalid absolute service descriptor');
const xml=x=>x.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
const unit=x=>'"'+x.replaceAll('\\','\\\\').replaceAll('"','\\"').replaceAll('%','%%').replaceAll('$','$$')+'"';
if(platform==='darwin')console.log(`<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>Label</key><string>com.bb84c.oh-my-bbff-hub</string>
<key>ProgramArguments</key><array>${[exe,cli,'serve','--port',port].map(x=>`<string>${xml(x)}</string>`).join('')}</array>
<key>EnvironmentVariables</key><dict><key>DSH_HOME</key><string>${xml(home)}</string></dict>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>AbandonProcessGroup</key><true/>
</dict></plist>`);
else if(platform==='linux')console.log(`[Unit]\nDescription=Oh-My-BBFF Hub\n\n[Service]\nEnvironment=${unit('DSH_HOME='+home)}\nExecStart=${[exe,cli,'serve','--port',port].map(unit).join(' ')}\nRestart=always\nRestartSec=5\nKillMode=process\n\n[Install]\nWantedBy=default.target`);
else throw Error('Expected darwin or linux');
NODE
