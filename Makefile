.PHONY: help build dev lint lint-fix test test-watch test-e2e cli-build cli-sync cli-watch cli-plan local-install release clean

help:
	@echo "Usage: make <target>"
	@echo ""
	@echo "  build          Build plugin (main.js)"
	@echo "  dev            Build in watch mode"
	@echo "  lint           Run ESLint"
	@echo "  lint-fix       Run ESLint with auto-fix"
	@echo "  test           Run tests"
	@echo "  test-watch     Run tests in watch mode"
	@echo "  test-e2e       Headless CLI e2e against REAL S3 (test prefix only; skipped without credentials)"
	@echo "  cli-build      Build headless CLI (dist/s3sync-cli.cjs)"
	@echo "  cli-plan       Show what a headless sync would do:  make cli-plan VAULT=/path"
	@echo "  cli-sync       One headless sync run:               make cli-sync VAULT=/path [ARGS=...]"
	@echo "  cli-watch      Headless sync loop:                  make cli-watch VAULT=/path [INTERVAL=300]"
	@echo "  local-install  Build and copy to Obsidian vault (requires .env)"
	@echo "  release        Lint, test, build, bump version, push, create GitHub release"
	@echo "                 Use BUMP=minor or BUMP=major to control version increment (default: patch)"
	@echo "  clean          Remove build artifacts"

ESLINT = node node_modules/eslint/bin/eslint.js
VITEST  = node node_modules/vitest/vitest.mjs

VERSION = $(shell node -p "require('./package.json').version")

# Load .env if it exists (defines OBSIDIAN_PLUGIN_DIR)
-include .env
export

# ── Build ──────────────────────────────────────────────────────────────────────

build:
	node esbuild.config.mjs production

dev:
	node esbuild.config.mjs

# ── Quality ────────────────────────────────────────────────────────────────────

lint:
	$(ESLINT) src/

lint-fix:
	$(ESLINT) src/ --fix

test:
	$(VITEST) run

test-watch:
	$(VITEST)

# ── Headless CLI (sync core without Obsidian) ──────────────────────────────────
# See docs/headless-cli.md. VAULT is a plain directory; S3 settings come from the
# vault's plugin data.json, S3SYNC_* env or ARGS (--prefix, --bucket, ...).

cli-build:
	node esbuild.cli.mjs

test-e2e:
	$(VITEST) run --config vitest.e2e.config.mts

cli-plan: cli-build
ifndef VAULT
	$(error VAULT is not set - usage: make cli-plan VAULT=/path/to/vault)
endif
	node dist/s3sync-cli.cjs plan --vault "$(VAULT)" $(ARGS)

cli-sync: cli-build
ifndef VAULT
	$(error VAULT is not set - usage: make cli-sync VAULT=/path/to/vault)
endif
	node dist/s3sync-cli.cjs sync --vault "$(VAULT)" $(ARGS)

cli-watch: cli-build
ifndef VAULT
	$(error VAULT is not set - usage: make cli-watch VAULT=/path/to/vault)
endif
	node dist/s3sync-cli.cjs watch --vault "$(VAULT)" --interval $(or $(INTERVAL),300) $(ARGS)

# ── Local install ──────────────────────────────────────────────────────────────
# Requires OBSIDIAN_PLUGIN_DIR in .env, e.g.:
#   OBSIDIAN_PLUGIN_DIR=O:/obsidian/notes/.obsidian/plugins/simple-s3-sync

local-install: build
ifndef OBSIDIAN_PLUGIN_DIR
	$(error OBSIDIAN_PLUGIN_DIR is not set — create a .env file with OBSIDIAN_PLUGIN_DIR=<path>)
endif
	cp main.js manifest.json styles.css "$(OBSIDIAN_PLUGIN_DIR)/"
	@echo "Installed v$(VERSION) to $(OBSIDIAN_PLUGIN_DIR)"

# ── Release ────────────────────────────────────────────────────────────────────
# Usage: make release        — patch bump (0.1.0 → 0.1.1)
#        make release BUMP=minor — minor bump (0.1.0 → 0.2.0)
#        make release BUMP=major — major bump (0.1.0 → 1.0.0)

BUMP ?= patch

release: lint test build
	@echo "Bumping $(BUMP) version from $(VERSION)..."
	node scripts/bump-version.mjs $(BUMP)
	@NEW_VERSION=$$(node -p "require('./package.json').version"); \
	git add package.json manifest.json versions.json; \
	git commit -m "chore: release v$$NEW_VERSION"; \
	git tag -a "$$NEW_VERSION" -m "v$$NEW_VERSION"; \
	git push origin HEAD --tags; \
	gh release create "$$NEW_VERSION" main.js manifest.json styles.css \
		--title "v$$NEW_VERSION" \
		--notes "Release v$$NEW_VERSION"; \
	echo "Released v$$NEW_VERSION"

# ── Misc ───────────────────────────────────────────────────────────────────────

clean:
	rm -rf main.js main.js.map dist
