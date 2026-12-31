// Verification reproducer: uses an in-memory SQLite database only. Rebuild db and MCP server first.
import { createSqliteDb, migrateSqlite } from '../../../packages/db/dist/index.js';
import { planStopCheckpoint, checkpointStatus } from '../../../apps/mcp-server/dist/lib/checkpoint.js';
const db=createSqliteDb({path:':memory:',loadVecExtension:true});migrateSqlite(db.db);
db.raw.prepare('INSERT INTO projects (id,slug,name,org_id) VALUES (?,?,?,?)').run('p','probe','probe','__solo__');
db.raw.prepare('INSERT INTO runs (id,project_id,session_id,agent_type,mode,status) VALUES (?,?,?,?,?,?)').run('r','p','s','claude_code','solo','in_progress');
function insert(i,tool='Bash',observed=100000+i) {
 const ev={v:1,source:{runId:'r',sessionId:'s',agentType:'claude_code',eventPhase:'post',toolUseId:'tool-'+i,subagentId:null,subagentType:null,observedAt:new Date(observed).toISOString(),workPackAssociation:'unknown'},executionStatus:tool==='Write'?'succeeded':'unknown',inputState:'captured',outputState:'omitted',exclusion:null};
 db.raw.prepare('INSERT INTO run_events (id,run_id,phase,tool_name,tool_use_id,tool_input,created_at) VALUES (?,?,?,?,?,?,?)').run('ev'+i,'r','post',tool,'tool-'+i,JSON.stringify({input:{},evidence:ev}),i);
}
for(let i=0;i<200;i++)insert(i);
insert(200,'Write');
const plans=[];
for(let i=0;i<6;i++) {const p=planStopCheckpoint(db,'probe','r',() => new Date(200000+i));plans.push({action:p.action,why:p.why,attempt:p.attempt,meaningfulInSnapshot:p.snapshot?.evidence.filter(e=>e.execution==='succeeded').length});}
insert(201,'Write',250000);
const next=planStopCheckpoint(db,'probe','r',() => new Date(300000));
console.log(JSON.stringify({plans,afterAnotherMutation:{action:next.action,why:next.why,attempt:next.attempt},snapshots:db.raw.prepare('SELECT status,attempts FROM checkpoint_snapshots').all(),uncovered:checkpointStatus(db,'probe','r').uncoveredCount},null,2));db.close();
