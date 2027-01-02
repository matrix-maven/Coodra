# Operating Coodra: recovery, upgrades and logs

Applies from 0.6.5.

## Dead-lettered jobs

Coodra queues its database writes. A job that runs out of retries, or can never succeed, is kept as **dead**. Nothing is replayed or deleted automatically.

```bash
coodra queue status
```

```bash
coodra queue list --dead
```

```bash
coodra queue inspect <job-id>
```

```bash
coodra queue replay <job-id> --dry-run
```

```bash
coodra queue replay <job-id>
```

All five accept `--json`. `list` shows 50 rows by default (`--limit`, at most 500). Payloads and stored error text are never printed, because they can contain prompt or tool content; a failure category is shown instead.

A dry run applies the real handler inside a transaction that is rolled back, so it changes no rows. It still opens the database for writing, so the file itself may change. A replay handles only the job you name, keeps its original ids, time, project and Run, and removes the job once the record is stored.

| Eligibility | Meaning | What to do |
| --- | --- | --- |
| `eligible` | The handler accepts it | Review, then replay |
| `not_found` | No such job (or it was already recovered) | Check `coodra queue list` |
| `not_dead` | Pending or being processed | Wait, or `coodra start` |
| `unsupported_queue` | `sync_to_cloud` or an unknown queue | Keep it for diagnosis |
| `invalid_payload` | Malformed, incomplete or unknown version | Keep it for diagnosis |
| `missing_dependency` | The project or Run it names does not exist | Restore that record first; Coodra never picks a replacement |
| `ownership_mismatch` | The job, payload and target disagree about project, Run, session, agent or organisation | Keep it for diagnosis |
| `superseded` | A session close queued before the Run started, or before its later end or activity | Keep it |
| `conflict` | A different record is already stored under this job's id | Keep it for diagnosis |
| `rejected` | The handler could not apply it | Run `coodra doctor` |

A `run_event` with no project or Run recorded is valid and stays unattributed.

Exit codes: `0` done; `1` refused or not eligible; `2` the replay was attempted and failed (the job is dead again), or the database cannot be used.

Every selection, outcome and refusal is recorded in `audit_events` with `event_type = 'queue.replay'`: job id, time, result (`selected`, `recovered`, `failed`, `refused`), category, queue and attempt count.

If a replay is killed part way, the job stays claimed for 30 seconds. After that a running service finishes it, or you can replay it again. Either way the same checks run again, the record is stored once, and the attempt ends as `recovered`, `refused` or `failed`. A takeover that cannot complete returns the job to dead; it is not retried unchecked. Only the current claimant can finish a job: an operator whose lease was taken over is told so (`not_dead`, exit 1) and records no outcome, even though the record may already be stored.

**Duplicates.** A job whose record already exists is removed only if the stored record is the same work. Otherwise the job is kept as dead with `destination_conflict`. This also applies to jobs the services process normally. A project or Run the job knows and the stored record lacks is filled in first, but only if the record would then agree with its Run (project, session and agent); otherwise the job is kept. A job whose own project and Run disagree is kept the same way. For telemetry and memory access every recorded value must match, including one that is present on only one side; only attribution and the agent's app version may differ.

**Old telemetry jobs.** `run_event` jobs with `phase: telemetry`, queued by 0.6.0, are no longer supported. They are refused and kept as dead. Like all telemetry jobs, they expire after the telemetry retention period.

**Stored errors.** A job's error holds a fixed phrase and an error code, never the input that caused it. Errors written by 0.6.4 and earlier are left as they are; the CLI and dashboard show only their category.

**Dashboard.** Its retry buttons work for cloud sync (`sync_to_cloud`) jobs only. Recover everything else with `coodra queue replay`.

## Upgrading

1. Save your work in every agent.
2. Back up: `coodra db backup`. Keep a copy of `~/.coodra/.env` and `~/.coodra/config.json` too.
3. `coodra stop`.
4. Install the new build.
5. `coodra db migrate`, then `coodra start`.
6. Quit and reopen each agent (Claude Code, Codex, any other MCP client). Restarting the services does **not** restart the stdio MCP server an agent launched.
7. `coodra doctor`. Check 41, "MCP processes run the installed build", lists any process still on an old build.

Check 41 reads the process list and compares each MCP process's start time with the time the installed build was written. It reports **stale** (started before the build), **unknown** (cannot tell, for example a second installation) or current. It cannot list processes on Windows and says so; restart your agents there. Coodra never stops an agent or an MCP process.

A 0.6.4 or older stdio server does not exit when its agent closes the connection, so it can outlive a restarted session. Quit the agent fully; if check 41 still lists the pid, end that process yourself.

### If an upgrade is interrupted

Run the install again, then `coodra db migrate` and `coodra start`. Queued jobs stay in the database. A job that was mid-processing is picked up again after 30 seconds.

Restore the backup (`coodra db restore`) only if `coodra doctor` reports that the database does not open or fails its checks, or a migration failed and will not re-run. Restoring discards everything recorded after the backup.

## Logs

| File | Writer | Bounded by |
| --- | --- | --- |
| `logs/mcp-server.log` | MCP daemon (stdout and stderr) | the daemon itself |
| `logs/web.log` | Web dashboard (stdout and stderr) | the dashboard itself |
| `logs/sync-daemon.log` | Sync daemon, team mode (stdout and stderr) | the daemon itself |
| `logs/cloudflared.log` | a Coodra relay that receives cloudflared's output | the relay; restarted empty with each tunnel |

Not managed by Coodra: the log of a stdio MCP server (its stderr belongs to the agent that launched it), and journald or Task Scheduler history.

Each file has one writer, and that writer rotates it. Do not append to these files from another program: a line written during a rotation can be lost.

Every 30 seconds each writer checks its own file. At the threshold it copies the file to `<name>.log.<UTC time>.gz` (readable by you only) and empties the original in place, so the process keeps writing to it.

| Setting | Default | Allowed |
| --- | --- | --- |
| `COODRA_LOG_MAX_BYTES` | 10485760 (10 MB) | 65536 to 1073741824 |
| `COODRA_LOG_MAX_FILES` | 5 archives per file | 1 to 50 |
| `COODRA_LOG_MAX_AGE_DAYS` | 7 | 1 to 365 |
| `COODRA_LOG_COMPRESS` | 1 | 0, 1, true, false |

Put them in `~/.coodra/.env`, then `coodra stop` and `coodra start`. An invalid value is ignored with a warning and the default is used.

**Bounds.** The threshold is checked on a timer, so a file can pass 10 MB by whatever is written in 30 seconds, including one very large write. The archive is as large as the file was. Age and count limits are applied on the same timer, and only to archives of that file's own name; other files and links are left alone.

**Large existing logs.** A file more than five times the threshold (50 MB by default) the first time rotation ever sees it is moved to `<name>.log.preserved-<time>`, uncompressed, and is never deleted automatically. Delete it yourself when you no longer need it. This needs free space for one copy. It happens once per file: `.<name>.log.rotation-state` records that rotation has seen it, and later bursts are ordinary archives under the count and age limits.

**Failures.** If rotation cannot write (no permission, full disk), the service keeps running, the log stays as it is, and one `log_rotation_failed` line with the system error code is written per hour.

`coodra logs <service>` and the dashboard follow the active file across rotation using a rotation counter kept in `.<name>.log.rotation-state`. A file replaced by something other than Coodra is detected by comparing content, which cannot see a replacement with the same beginning and the same bytes at the old position. `coodra db backup --include-logs` includes only active `*.log` files, not archives.

**Tunnel log lines.** The relay writes only whole lines, so cloudflared's stdout and stderr never mix within one and each archive ends at a line end. A line longer than 64 KiB is written as several lines, and a last line without an end gets one when the program exits. A line still being written is lost if the relay itself is force-killed.

**Windows.** The tunnel relay is not used there, so `cloudflared.log` is only reset when a tunnel starts. Rotation of service logs is untested there. The Task Scheduler launcher holds the log open, which is likely to block emptying it; expect the diagnostic above and continued growth.
