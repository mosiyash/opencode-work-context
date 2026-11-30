.PHONY: commit-inspect commit-inspect-paths commit-create test-commit-flow

commit-inspect: ## Create a compact candidate for the dirty worktree; DEBUG=1 shows timings
	@python3 .opencode/commit-candidate/commit-candidate.py inspect

commit-inspect-paths: ## Create a compact candidate; exact paths are read from stdin
	@python3 .opencode/commit-candidate/commit-candidate.py inspect --paths-stdin

commit-create: ## Commit an unchanged candidate; OPENCODE_COMMIT_CANDIDATE and message stdin are required
	@python3 .opencode/commit-candidate/commit-candidate.py commit --candidate-env --message-stdin

test-commit-flow: ## Run installed commit-candidate flow tests
	@test -f .opencode/commit-candidate/tests/commit-candidate.test.sh || { printf '%s\n' 'Error: commit-candidate tests are not installed' >&2; exit 1; }
	@sh .opencode/commit-candidate/tests/commit-candidate.test.sh
