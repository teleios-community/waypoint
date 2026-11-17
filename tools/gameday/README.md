# The game day

`make gameday` breaks one thing in Waypoint on your cluster and doesn't tell you what. You handle it as if it were a real incident: notice it, declare it, keep a timeline, keep support informed, find the cause and fix it. When your diagnosis is written down, `make gameday-reveal` tells you what was broken and exactly when. `make gameday-reset` puts back whatever is still broken.

It is the game day in Project 12. Read the brief before you start: it says what to have running and open, and what to write.

## Before you start

- Waypoint is running from your chart in a namespace of a Kubernetes cluster, and it is healthy. The game day refuses to start if `api`, `web` or `db-0` isn't.
- Your `kubectl` context points at that cluster. The game day uses whatever `kubectl config current-context` says, and prints it.
- Your monitoring is running, `tools/loadgen.sh` is running against the Gateway, and your incident record is open.
- You haven't read the game day's code. Start cold.

## Using it

```bash
make gameday NAMESPACE=waypoint-production           # break something. Note the time it prints
make gameday-reveal NAMESPACE=waypoint-production    # after your diagnosis is written down
make gameday-reset NAMESPACE=waypoint-production     # put back whatever is still broken
```

`NAMESPACE` is the namespace Waypoint runs in. It has no default: the game day only runs against Kubernetes, never against Docker Compose.

### Start

`make gameday` checks that Waypoint is healthy, picks one of four faults at random, puts it in place and records which one and when. It says nothing about what it picked, and it takes the same time whichever it is. It prints the time it started, for your timeline:

```text
gameday: game day for Waypoint in namespace waypoint-production, on the cluster of kubectl context kind-waypoint
gameday: Waypoint is healthy: api 2 available, web 2 available, db-0 Ready
gameday: drawing one fault and putting it in place. This takes 20 seconds, whichever it is

gameday: The game day started at 14:03:07. Something in waypoint-production is broken now, or soon will be.
gameday: Work only from your alerts, your dashboard, kubectl and the logs, and write the timeline as you go.
...
```

Not every fault shows at once, and not every fault reaches passengers straight away. The injection time in the reveal is when it went in; your first symptom will be later than that.

Every fault is in your Waypoint namespace, and every one can be fixed by an ordinary operator action, the kind your runbooks should hold. Nothing outside that namespace is changed.

If your chart is missing something that one of the four faults depends on, `start` says so plainly and draws from the others. A second game day never draws the same fault as the one before it, unless that is the only one possible.

Only one game day runs at a time on your machine. `make gameday` refuses to start another until the current one has been reset.

Before a second game day, let your monitoring settle. Restarts from the last one, or from anything you changed since, stay on any panel or alert that counts them over a window, often 15 minutes. Wait until those are back to zero, so that the first thing you see is new.

### Reveal

`make gameday-reveal` prints the fault, what was changed, and the injection time, in your local time and in UTC. Paste its output into your incident record unedited. You can run it as often as you like, before or after a reset; it changes nothing.

### Reset

`make gameday-reset` puts back what the game day changed, whatever state you left things in: untouched, half fixed, or fully fixed by you. If you have already fixed it, reset finds nothing to change, or puts back exactly what was there before. It waits until what it changed has settled, and tells you what it did. It is safe to run at any time, including when no game day is running.

Fix the incident yourself first. Project 12 asks for your recovery, from your `loadgen.sh` figures; reset is for afterwards, and for when you want a clean start.

## Where the record is kept

The fault and the time are written to one file outside your repository and outside the cluster:

```text
~/.local/state/trecho-gameday/record        ($XDG_STATE_HOME/trecho-gameday/record if you set it)
```

It survives closing the terminal and restarting your computer, so you can reveal and reset the next day. It isn't in your repository, so `git status` and your editor never show it, and nothing about it appears in the cluster. It is packed, so looking at it shows nothing readable.

It is sealed against a casual look, not against someone determined to read it: anyone who sets out to unpack it, or the game day's own code, can. That would only spoil your own game day. Don't, until you have revealed.

Don't delete the record while a game day is running: reset needs it to know what to put back. If the cluster the game day ran in has been deleted, reset says so and closes the record.

## When something goes wrong

| Message | What to do |
| --- | --- |
| `a game day is already running` | Finish it: `make gameday-reveal`, then `make gameday-reset` with the namespace it names |
| `Start the game day from a healthy Waypoint` | Fix what it names, or reinstall your chart, then start again |
| `can't read namespace …` | Check `kubectl config current-context` and the namespace name |
| `another gameday command is running` | Wait for it. If none is running, one was interrupted: remove the folder it names |
| `reset didn't finish` | Read the error above it, sort it out, and run `make gameday-reset` again. The record is kept until a reset succeeds |

## What it needs

`bash` (the 3.2 on a Mac is enough), `kubectl` with the access you operate Waypoint with (on kind, the admin access you already have), and `gzip` and `base64`, which macOS, Linux and WSL all have. The game day's code is packed inside `gameday.sh`.
