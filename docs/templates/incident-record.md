# Incident 0001: (what passengers saw, in one line)

(Copy this file to `docs/incidents/0001.md`. Replace every line in brackets. Keep the headings.)

Date:
Declared at:
Resolved at:
Written by:

## Severity and why

(SEV1, SEV2 or SEV3, from the severity scale. Then one or two sentences on what you saw that put it there: how many requests were failing, how slow, or what would happen if it were left. If you changed the severity during the incident, say when and why.)

## Timeline with clock times

(Write this during the incident, not afterwards. One line per event, with the clock time, in one time zone. What you saw, what you ran, what it told you, what you decided. Rough is fine.)

| Time | What happened |
| --- | --- |
|  |  |

## Every status update as sent

(Every update to support, word for word, with the time it went out. At the intervals your severity's row in the severity scale sets, from detection to resolution, even when the update is "no change".)

```text
HH:MM
Passengers see: …
We are: …
Next update: HH:MM
```

## Diagnosis as written before the reveal

(What you believe is broken, and the evidence that points there. Write it before you run `make gameday-reveal`, and don't edit it afterwards. If you were unsure between two causes, say which and why.)

## The reveal output

(The output of `make gameday-reveal`, pasted unedited.)

```text
```

## Time to detect, time to mitigate, time to resolve

(Each one as a duration, with the two clock times it runs between, and where each time comes from. Start from the injection time in the reveal output. Time to detect ends at your first symptom, the one you name in the timeline; if you declared the incident later, give that time as well.)

| Measure | From | To | Duration |
| --- | --- | --- | --- |
| Time to detect |  |  |  |
| Time to mitigate |  |  |  |
| Time to resolve |  |  |  |

## Requests failed, from `loadgen.sh` or a query

(How many requests failed, out of how many, over what period. Paste the `loadgen.sh` summary or the query and its result, so that someone else can check the figure.)
