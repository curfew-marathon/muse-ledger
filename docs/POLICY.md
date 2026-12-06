# Policy reference

A policy is JSON. Unknown keys are rejected (a typo must not silently weaken a
security policy). Missing lists mean empty, which under default deny means
"nothing allowed".

```json
{
  "version": "1",
  "defaultEffect": "deny",
  "allowedTools": ["read_file", "edit_file", "run_command"],
  "deniedTools": ["delete_file"],
  "pathRules": {
    "read":  { "allow": ["**"],       "deny": [".env", "**/.env"] },
    "write": { "allow": ["src/**"],   "deny": [".git/**"] }
  },
  "commandRules": { "allow": ["npm test"], "deny": ["rm -rf", "curl"] },
  "requireApprovalFor": ["edit_file", "write_file", "edit"]
}
```

## Evaluation order for each executed call
1. `deniedTools`, then `allowedTools` (default deny).
2. Arguments must be a JSON object, otherwise the scope cannot be checked.
3. Command (`command` or `cmd` argument): every segment of a compound command is
   checked. Deny rules win. Anything with substitution or `sh -c` is refused.
4. Paths (`path`, `file_path`, `filePath`, `file`, `directory`, `dir`, `target`,
   `destination`, `source`, `paths[]`, `files[]`): normalized first (`.` and `..`
   resolved, backslashes converted, absolute paths made relative to the session
   cwd). A path that leaves the workspace is denied. Deny rules win over allow
   rules and match case-insensitively. A tool listed in `requireApprovalFor`
   uses `pathRules.write`, any other tool uses `pathRules.read`.
5. Only if 1 to 4 pass: a tool in `requireApprovalFor` (and every `edit` event if
   `edit` is listed) needs an `approval.requested` covering the same call, tool
   and path or command, resolved with `policyResult: "allow"` by `user`, before
   the first edit or tool result of that call.

An out-of-scope action is reported once for its scope violation. Its message
also says if it lacked an approval.

## Command patterns
Without `*`: token-wise prefix (`npm test` matches `npm test --silent`, not
`npm testing`). With `*`: anchored glob over the whole segment. Wrappers (`env`,
`time`, `nohup`, ...), leading `VAR=value`, and directory prefixes on the program
name are stripped before matching.

## Limits (be honest about them)
- Command analysis is static and conservative, not a shell. Redirections to
  files, aliases, and scripts that call other programs are not followed.
- Which tools are mutating is whatever `requireApprovalFor` says. A mutating tool
  missing from that list is checked against read rules.
- Rules judge the log. They cannot prove the log is complete or unmodified
  before export (see the threat model).

## Rule ids
See `POLICY_RULES` in `packages/core/src/policy.ts` (id, severity, title).
Calls the log shows as rejected or cancelled, with no edit, did not run and are
counted as `blockedCalls`, not violations.
