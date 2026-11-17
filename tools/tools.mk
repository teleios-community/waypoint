# The tools that ship with Waypoint. The Makefile includes this file.
#
#   make events RATE=5      change trip statuses RATE times a second (see tools/events)
#   make gameday            break something, without saying what (see tools/gameday)
#   make gameday-reveal     say what was broken, and when
#   make gameday-reset      put it back
#
# NAMESPACE is empty for Docker Compose on this machine, or names the Kubernetes
# namespace Waypoint runs in: make events RATE=5 NAMESPACE=waypoint-staging

RATE ?= 5
NAMESPACE ?=

.PHONY: events gameday gameday-reveal gameday-reset

events:          ; @RATE="$(RATE)" NAMESPACE="$(NAMESPACE)" tools/events/events.sh
gameday:         ; @NAMESPACE="$(NAMESPACE)" tools/gameday/gameday.sh start
gameday-reveal:  ; @NAMESPACE="$(NAMESPACE)" tools/gameday/gameday.sh reveal
gameday-reset:   ; @NAMESPACE="$(NAMESPACE)" tools/gameday/gameday.sh reset
