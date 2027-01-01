.PHONY: check install types test build
check: install ## Types and tests; run before every commit
	@$(MAKE) -j2 types test
install:
	bun install --frozen-lockfile
types:
	bun run typecheck
test:
	bun run test
build: ## One file with everything inside, for this machine
	bun build --compile --minify src/main.ts --outfile becario
