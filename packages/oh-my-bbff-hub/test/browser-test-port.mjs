import {randomInt} from 'node:crypto';
import {once} from 'node:events';
import {createServer} from 'node:net';

// Some Windows hosts allocate TCP ephemeral ports from the low thousands,
// including ports Fetch refuses even when a listener can bind successfully.
export async function browserTestPort(exclude=[]){
  for(let attempt=0;attempt<32;attempt++){
    const port=randomInt(42000,49000);
    if(exclude.includes(port))continue;
    const socket=createServer();socket.listen({host:'127.0.0.1',port,exclusive:true});
    try{await once(socket,'listening');}
    catch(e){if(['EADDRINUSE','EACCES'].includes(e.code))continue;throw e;}
    await new Promise((resolve,reject)=>socket.close(e=>e?reject(e):resolve()));
    return port;
  }
  throw Error('No available browser-safe fixture port');
}
