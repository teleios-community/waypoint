# Restore drill: (database, and the date)

(Copy this file to `docs/restore-drill.md`. Replace every line in brackets. Keep the headings.)

Database:
Date of the drill:
Run by:

## The commands

(Every command, in order, exactly as you ran it, with the clock time beside the ones that matter: the backup with `pg_dump -Fc`, the recognisable rows added before and after it, the table destroyed, the restore, and the check that shows what came back.)

```bash
```

## The measured figures

(Measured, not estimated, with the clock times they come from.)

| Figure | Measured |
| --- | --- |
| Time of the backup |  |
| Time the table was destroyed |  |
| Time service was restored |  |
| Recovery time: destroyed to restored |  |
| Data lost: time between the backup and the loss |  |
| Rows written before the backup that came back |  |
| Rows written after the backup that came back |  |

## The verdict against the targets

(Yes or no against each target, from the figures above, not from what you hope. Then say plainly what would have to change for each "no" to become "yes".)

| Target | Value | Met? |
| --- | --- | --- |
| Recovery point objective | No more than 1 hour of bookings lost |  |
| Recovery time objective | Service restored within 30 minutes |  |
