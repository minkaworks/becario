.PHONY: check install types test real build
check: install ## Types and tests; run before every commit
	@$(MAKE) -j2 types test
install:
	bun install --frozen-lockfile
types:
	bun run typecheck
test:
	bun run test
real: ## Real microVMs, without a model unless a Claude key is set; needs msb and KVM or Apple Silicon
	bun test/real/microsandbox.ts
build: ## One file with everything inside, for this machine
	bun build --compile --minify src/main.ts --outfile becario
