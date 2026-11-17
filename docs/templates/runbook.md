# Runbook: (alert name)

(Copy this file to `docs/runbooks/<alert-name>.md`, named exactly as the alert, and point the alert's `runbook_url` at it. If no alert caught the problem this runbook is for, name it after the alert that should have, and add that alert or say why there isn't one yet. Write it for someone on the rota who has never seen this alert before, at three in the morning. Replace every line in brackets. Keep the headings.)

Alert:
Severity:
Dashboard:

## What passengers see

(In plain words, what a passenger at a terminal sees while this alert is firing.)

## Confirm (one command)

(One command that shows whether the alert is real, and what it prints when it is.)

```bash
```

## Diagnose (numbered checks, each a command with its healthy output and where to go if it isn't)

(Cover more than one cause. Each check is a command that can be pasted as it is.)

1. (what this checks)

   ```bash
   ```

   Healthy:

   ```text
   ```

   If it isn't: (the next check, or which part of Mitigate)

2.

## Mitigate

(The fastest safe way to restore service, for each cause found above. Commands, and how to tell it has worked.)

## Escalate

(Who to call, how, and after how long without progress.)

## Afterwards

(What to record, and where: the incident record, the timeline, what to check the next day.)
