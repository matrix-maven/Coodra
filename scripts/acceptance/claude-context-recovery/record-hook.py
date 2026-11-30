"""Content-free native hook receipts. A test-only control can block compaction."""
import json
import os
import pathlib
import sys
import time

payload = json.load(sys.stdin)
receipt = {key: payload.get(key) for key in
           ('hook_event_name', 'session_id', 'trigger', 'source', 'tool_name', 'tool_use_id')}
receipt['at'] = time.time()
with pathlib.Path(os.environ['COODRA_ACCEPTANCE_ROOT'], 'hooks.jsonl').open('a') as stream:
    stream.write(json.dumps(receipt) + '\n')
if payload.get('hook_event_name') == 'PreCompact' and os.environ.get('COODRA_ACCEPTANCE_BLOCK') == '1':
    print(json.dumps({'decision': 'block', 'reason': 'Synthetic blocking control; never install this hook.'}))
