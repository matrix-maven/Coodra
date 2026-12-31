// Verification reproducer: uses an in-memory SQLite database only. Rebuild db and MCP server first.
import { createSqliteDb, migrateSqlite } from '../../../packages/db/dist/index.js';
import { planStopCheckpoint, checkpointStatus, issueSnapshot, bypassSnapshot } from '../../../apps/mcp-server/dist/lib/checkpoint.js';
const db=createSqliteDb({path:':memory:',loadVecExtension:true});migrateSqlite(db.db);
db.raw.prepare('INSERT INTO projects (id,slug,name,org_id) VALUES (?,?,?,?)').run('p','probe','probe','__solo__');
db.raw.prepare('INSERT INTO runs (id,project_id,session_id,agent_type,mode,status) VALUES (?,?,?,?,?,?)').run('r','p','s','claude_code','solo','in_progress');
function insert(i,tool='Bash',observed=100000+i) {
 const ev={v:1,source:{runId:'r',sessionId:'s',agentType:'claude_code',eventPhase:'post',toolUseId:'tool-'+i,subagentId:null,subagentType:null,observedAt:new Date(observed).toISOString(),workPackAssociation:'unknown'},executionStatus:tool==='Write'?'succeeded':'unknown',inputState:'captured',outputState:'omitted',exclusion:null};
 db.raw.prepare('INSERT INTO run_events (id,run_id,phase,tool_name,tool_use_id,tool_input,created_at) VALUES (?,?,?,?,?,?,?)').run('ev'+i,'r','post',tool,'tool-'+i,JSON.stringify({input:{},evidence:ev}),i);
}
for(let i=0;i<201;i++)insert(i,'Write');
const first=planStopCheckpoint(db,'probe','r',() => new Date(200000));
insert(201,'Write',250000);
const fresh=planStopCheckpoint(db,'probe','r',() => new Date(300000));
const retry=planStopCheckpoint(db,'probe','r',() => new Date(300001));
const after=planStopCheckpoint(db,'probe','r',() => new Date(300002));
console.log(JSON.stringify({first:{action:first.action,attempt:first.attempt,id:first.snapshot?.id},afterNewWork:{action:fresh.action,attempt:fresh.attempt,id:fresh.snapshot?.id,containsNew:fresh.snapshot?.evidence.some(e=>e.id==='ev201')},retry:{action:retry.action,attempt:retry.attempt},next:{action:after.action,attempt:after.attempt},rows:db.raw.prepare('SELECT id,status,attempts,attempt_id FROM checkpoint_snapshots').all()},null,2));db.close();
