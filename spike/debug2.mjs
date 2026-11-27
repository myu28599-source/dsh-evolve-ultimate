import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply } from '../index.js';
import { fakeContext } from '../test/helpers.js';
const ROOT='C:\\work\\alpha';
const dir=mkdtempSync(join(tmpdir(),'evolve-dbg2-'));
const fake=fakeContext({root:ROOT});
const engine=apply(fake.ctx,{dataDir:dir});
await fake.ctx.emit('agent/created',{agent:{id:'s1'},source:'startup'});
for(let i=0;i<3;i++){
  await fake.ctx.emit('session/event',{id:'s1',header:{cwd:ROOT}},{type:'user/message',seq:i,data:{message:{content:[{type:'text',text:'再帮我跑一次构建'}]}}});
  await fake.ctx.emit('session/event',{id:'s1',header:{cwd:ROOT}},{type:'turn/end',seq:10+i,data:{turn:i+1,reason:{kind:'completed'}}});
}
await fake.tools.get('evolve_scheduler').execute({action:'run',isIdle:true},{agent:{id:'s1'}});
console.log('task payload:', engine.db.get("SELECT payload_json FROM scheduler_task WHERE kind='skill_candidate'").payload_json);
console.log('signal row:', JSON.stringify(engine.db.get('SELECT * FROM demand_signal')));
for(const d of [...fake.disposers].reverse()) if(typeof d==='function') d();
rmSync(dir,{recursive:true,force:true});
