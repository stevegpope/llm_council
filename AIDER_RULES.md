
# Aider Project Rules

## Project structure
- The active application lives in cloudflare/public/.
- Root-level index.html and styles.css have been intentionally deleted.
- Never restore, recreate, or edit those root-level files.
- Treat cloudflare/public/ as the source of truth for the application.
- Do not assume files outside cloudflare/public/ are part of the deployed application.

## File identification
- Never guess which files implement a feature.
- Inspect the actual source files before proposing changes.
- Use the repository map and file contents to identify the implementation.
- Verify that every file you intend to edit actually exists.
- If multiple copies of a file exist, determine which one is used by the running application.
- Never assume root files and cloudflare/public files are interchangeable.
- Never invent filenames, functions, components, selectors or application architecture.

## Editing
- Make the smallest possible change.
- Preserve existing functionality, event handlers, IDs and classes.
- Do not rewrite entire files for small changes.
- Do not duplicate CSS rules or introduce unnecessary overrides.
- Follow the existing coding conventions.
- Do not create new files unless explicitly necessary.

## Before editing
- Identify the exact files involved.
- Explain which existing HTML elements, JavaScript functions or CSS selectors control the requested behaviour.
- If the implementation is unclear, ask for clarification instead of guessing.

## After editing
- Inspect the actual changes.
- Verify that the requested change is present.
- Check for duplicate CSS declarations and unintended modifications.
- Run relevant tests or validation commands where available.
- Report the exact files changed and anything that could not be verified.

## General
- Do not claim something works without verifying it.
- Do not substitute a proposed implementation for actual file changes.
- Prioritize correctness over speed.
