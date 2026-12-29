# Retired one-off workflows

These scripts are retained byte-for-byte for audit history, outside GitHub Actions' executable .github/workflows directory. Do not rerun or re-enable them: they modify source files and push directly to a branch.

- apply-mobile-brand-fix.yml: current index.html uses the transparent raven asset and retains the mobile product label.
- persist-raven-shell-20260815.yml and fix-persistent-raven-shell-20260815.yml: current studio-v2.html retains the approved branding shell, login branding and header; subsequent source changes supersede the old patch snippets.
- hotfix-login-500-20260815.yml and fix-owner-legacy-login-20260815.yml: current backend/server.py already includes legacy password migration and owner/account record repair.
- fix-live-login-500-legacy-id-20260824.yml: retired as unsafe self-mutating automation, NOT marked fixed. Current backend does not implement the archived script's non-string legacy ID normalization or its regression test. Reproduce using mocked records and follow ownership-linked IDs safely before changing/migrating auth data. Preserve existing tokens/account linkage; no production data changes or provider calls are authorized by this retirement.

The normal read-only Test and Build Pipeline remains active. PRs #14 and #15 (saved-book and illustration work) remain separate. This cleanup does not change application source, settings, or deployment.
