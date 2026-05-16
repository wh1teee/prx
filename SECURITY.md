# Security Policy

Please report suspected security issues privately to the maintainer instead of opening a public issue.

When reporting:

- describe the affected command and version
- include reproduction steps
- explain whether the issue affects local auth context, repository data, or command execution

This project is a local CLI that relies on the GitHub CLI for authentication and transport. Security fixes will prioritize issues that could expose credentials, repository metadata, or unsafe command behavior.
