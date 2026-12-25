# Versioning and release policy

`local-git-workflow` uses Semantic Versioning for its 0.x line.

## Pre-1.0

- The package version, `git-workflow --version`, bundled Skill metadata version, and `CHANGELOG.md` entry must agree for each release.
- Minor versions may include breaking changes to the CLI, JSON output, policy schema, exit codes, or security behavior. Such changes must update the README and `CHANGELOG.md`.
- Patch versions contain backward-compatible fixes.
- `CHANGELOG.md` records releases newest first as `## <version> — YYYY-MM-DD`; it does not keep an `Unreleased` section.

## Release gates and support

- Supported platforms are macOS and Linux. Windows 10/11 is an unverified target: CI passes on `windows-latest` for Node 20 and 22, but no Windows 10/11 support is claimed until real-machine verification.
- Public source previews must disclose the Windows verification gap and must not describe Windows as supported or verified. Publishing a preview does not close the Windows 10/11 real-machine verification gap.
- No LTS or long-term support branch is promised. The latest 0.x line is the maintained line.
- npm publication is not approved by default. `private: true` stays in `package.json` to block accidental publication until a separate release decision changes it.
