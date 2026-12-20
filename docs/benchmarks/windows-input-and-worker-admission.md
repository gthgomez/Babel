# Windows prompt latency and Desktop admission

The foreground frame change in [#700](https://github.com/gthgomez/Babel/pull/700)
reduced prompt echo delay in every measured pair. Desktop admitted one active
turn. The experiments did not establish a hardware concurrency ceiling.

## Prompt echo

The control was the [#699 package](https://github.com/gthgomez/Babel/actions/runs/50349180602).
The [combined package](https://github.com/gthgomez/Babel/actions/runs/50364243786)
included the frame change in `7266123`. Its source tree matched merged main
`132e35bc`. All packaged files except the build metadata matched the
[post-merge build](https://github.com/gthgomez/Babel/actions/runs/50377923947).
Only the recorded source commit changed in that file.

Each cell below is the median delay in milliseconds across 20 keys in one
fresh Windows pseudoconsole. The last row takes the median across five blocks.
The unit of replication is the block. Keys within a process share state.

| Block | Node control | Node combined | PowerShell control | PowerShell combined |
| --- | ---: | ---: | ---: | ---: |
| 1 | 35.055 | 5.185 | 35.725 | 5.035 |
| 2 | 35.275 | 5.480 | 36.130 | 5.070 |
| 3 | 36.160 | 5.235 | 35.570 | 4.910 |
| 4 | 35.910 | 5.040 | 36.320 | 5.100 |
| 5 | 42.915 | 5.100 | 35.460 | 5.445 |
| Median | 35.910 | 5.185 | 35.725 | 5.070 |

For direct Node, 70 of 100 control echoes exceeded 25 ms. None of the 100
combined echoes did. The slowest observed echoes were 53.23 and 16.01 ms.
Startup still took a median 832 ms through Node and 1,099 ms through PowerShell
on the combined build. Peak committed memory for the PowerShell process tree
through cancellation was about 130 MiB on both builds.

### Measurement procedure

1. Use Node 24.22 and PowerShell 7.6 on Windows with the same locked dependencies,
   an empty project, disposable home and state, and external services blocked.
   Launch the packaged CLI directly or through a no-profile PowerShell script.
2. Use a fresh 120 by 32 ConPTY for each launch. Discard one warm-up pair per
   route. Alternate build order, starting the first measured pair with the
   combined package.
3. After initial output, type `zebratyphwindkuslcog` one character at a time.
   Cycle waits of 135, 158, 97, 181, 111, 140 and 156 ms. Measure from each
   input write to the first output containing that key before the next input.
   Record missing echoes and forced exits as failures. Use the first output
   block of at least 800 bytes for the startup proxy.
4. Resize to 21 by 6 and back, then check the draft before further input.
   Submit, cancel setup and check that the draft remains marked unsent.
   Both builds passed those checks in every measured pair.

Output can include a redraw of existing text. This proxy cannot establish
screen paint latency. These measurements cover one Windows machine.

## What twenty submissions exercised

The admission probe called the renderer's `sendMessage` function repeatedly
in one event-loop turn using a synthetic composer and a direct worker bridge.
Each accepted request had to read fresh random file content using a real
worker. The model decisions were scripted. Both `33fad503` and the combined
build produced the same counts.

| Calls | Forwarded | Independently checked reads | Never forwarded |
| ---: | ---: | ---: | ---: |
| 1 | 1 | 1 | 0 |
| 10 | 1 | 1 | 9 |
| 20 | 1 | 1 | 19 |

The last draft remained in the composer. The unforwarded requests had no
queue entries. This probe bypassed Electron main and did not automate clicks.

Separate lifecycle checks found that keeping every conversation owned by
one worker exhausted its 16-thread allowance on the seventeenth attempt.
Releasing inactive ownership allowed 64 distinct creations before the worker
lifetime limit. [#701](https://github.com/gthgomez/Babel/pull/701) releases
inactive conversations and rotates an idle worker at that boundary. The
combined client completed ten conversations sequentially and resumed the
first with a second verified turn.

In a separate correctness experiment each build completed 20 indexed
one-function repairs in fresh projects, one process at a time. Each required
a real edit, a passing test, an independent held-out check and a durable
completion. Interrupted attempts restarted from scratch. These counts do
not measure throughput. Paging and disk pressure interrupted the continuous
20-conversation trials. Parallel execution and sustained tool capacity remain
unqualified.
