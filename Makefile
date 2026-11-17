# Waypoint
#
#   make lint        lint every service
#   make test        run every service's tests (the database tests need DATABASE_URL)
#   make lint-api    one service at a time: lint-web, test-api, test-web and so on
#
# The tools (make events, make gameday) live in tools/tools.mk.

SERVICES := $(patsubst %/package.json,%,$(wildcard api/package.json web/package.json notifications/package.json worker/package.json mock-provider/package.json))

.PHONY: lint test $(addprefix lint-,$(SERVICES)) $(addprefix test-,$(SERVICES))

lint: $(addprefix lint-,$(SERVICES))

test: $(addprefix test-,$(SERVICES))

$(addprefix lint-,$(SERVICES)): lint-%: %/node_modules/.package-lock.json
	cd $* && npm run lint

$(addprefix test-,$(SERVICES)): test-%: %/node_modules/.package-lock.json
	cd $* && npm test

# Dependencies are installed the first time, and again when a lock file changes.
%/node_modules/.package-lock.json: %/package-lock.json
	cd $* && npm ci --no-audit --no-fund

include tools/tools.mk
