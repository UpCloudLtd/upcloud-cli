# maintainer-agent

The maintainer agent investigates CLI parity with the UpCloud API and Go SDK v9. It proposes P1 findings for new capabilities and P2 findings for SDK v8-to-v9 migrations. It does not perform security work. Maintainers review findings and approve any proposed implementation; the agent creates draft PRs, which humans review and merge.

## Initial production pilot

Daily discovery is disabled. After setup and merge to the default branch, start a discovery run manually using **Actions > maintainer-agent > Run workflow** and select an area. Comment commands are enabled as soon as the workflows are active, subject to the authorization and state checks below. Snoozed findings will not reactivate automatically until the schedule is enabled; use the unsnooze command to resume them during the pilot.

Review the first finding against the CLI, SDK and existing issues. Exercise discussion and snooze, approve one useful bounded finding, and verify the resulting draft PR, CI, publisher identity, memory and cost before enabling the daily schedule through a reviewed change.

Manual area discovery pauses when 10 actionable findings await review. The agent creates or refreshes one publisher-owned capacity notice with a link to the queue. Approve, close or snooze findings to make room; close the notice when capacity is available. Discovery resumes on the next manual run without advancing the saved area while paused. Explicit commands remain available. If the notice's status markers are damaged, the run warns without overwriting it and still uses the live finding count. A queue filled after the precheck can still cause publication to fail.

Before relying on the notice, verify it in a live run: creation and refresh without duplicates or capacity-only failure issues, and resumed discovery after a slot opens.

## Commands

Post each command as a new, separate comment. Users need repository `write`, `maintain` or `admin` access, and the agent checks the target's ownership and state.

| Command | Target | Effect |
| --- | --- | --- |
| `/maintainer-agent discuss <question>` | An open agent finding awaiting approval or snoozed | Discusses the finding without approving or changing its state. |
| `/maintainer-agent approve` | An eligible active agent finding | Starts an implementation attempt and proposes a draft PR. |
| `/maintainer-agent snooze YYYY-MM-DD` | An open finding awaiting approval | Pauses it until a future UTC date, without closing it or occupying a waiting slot. |
| `/maintainer-agent unsnooze` | A snoozed finding | Resumes it; approval remains a separate action. |
| `/maintainer-agent fix` | An eligible open agent-owned draft PR | Proposes one update for failing checks and eligible review feedback. |
| `/maintainer-agent <instruction>` | An issue | Requests in-scope work, subject to the agent's publication policy. |

During the pilot, snoozes require manual unsnoozing because scheduled reactivation is disabled. Discussion remains available while snoozed, but approval is blocked until the finding is resumed. Invalid snooze and unsnooze commands receive a response without changing state.

PR close and reopen events do not start a workflow during this manual-only pilot. On the next agent run from a comment on that finding or PR, trusted preflight checks the live PR and aligns the finding labels. If that run is a fix request on a closed or merged PR, it updates the finding state and skips the AI fix attempt.

The separate [fix workflow](../../.github/workflows/maintainer-agent-fix.md) reads the PR at a verified commit without checking it out or giving the agent shell or file-editing tools. The publisher can apply one proposed commit to that exact draft PR head. If the head changes during the attempt, the update is rejected rather than overwriting newer work. Update an older draft from the default branch first if its protected configuration differs. Fix proposals can change CLI, test, example and documentation files; maintainers make dependency and configuration changes themselves.

After a fix push, wait for **Maintainer agent PR checks** to finish. That separate read-only PR workflow runs tests and lint on updates to same-repository `agent/` PRs, even when only non-Go files change. If checks fail or more work is needed, post a **new** `/maintainer-agent fix` comment on the PR. Do not rerun the old workflow run. The publisher includes this instruction in its result comment. Review the checks and changes before merging.

## SDK policy

The agent uses a published SDK v9 tag, including prerelease tags, for actionable work. It does not investigate untagged SDK branches. Features and migrations use the tagged version on the default branch; when work needs a newer tag, the agent proposes a separate shared SDK upgrade first. Existing human PRs can use untagged commits; there is no SDK-tag merge check as part of this rollout.

## Setup and safety

Before enabling production use:

- Install an approved GitHub App on this repository with Contents, Issues and Pull requests read and write. Configure repository variables `MAINTAINER_AGENT_APP_ID` and `MAINTAINER_AGENT_PUBLISHER_ID` (the numeric bot user ID), and the `MAINTAINER_AGENT_APP_PRIVATE_KEY` secret. Do not expose the private key to the agent job.
- Create the labels: `maintainer-agent`, `agent:finding`, `agent:awaiting-maintainer`, `agent:snoozed`, `agent:approved`, `agent:blocked`, `agent:waiting-sdk-tag`, `agent:tracked`, `agent:activity`, `agent:new-feature`, `agent:sdk-v9-migration`, `new-resource`, `new-operation`, `new-field` and `sdk-v9`.
- Protect the default branch. The publisher App can write to branches permitted by repository rules; its credential is separate from the AI job.
- Protect `memory/repo-assist-memory`: at minimum block force pushes and deletion. This does not prevent users or workflows with write access from adding commits. Stronger creation and update restrictions require a GitHub App configured for repo-memory with ruleset bypass; the default Actions token cannot bypass those restrictions. Ensure broader repository or organization rules do not block memory saves. Follow the [gh-aw memory branch protection guide](https://github.github.com/gh-aw/reference/repo-memory/#protect-memory-branches-with-a-ruleset).
- Confirm organization Copilot CLI billing and set a budget or alert. The workflow uses `copilot-requests: write`.

The app must be installed for this repository explicitly. Use an organization-approved secret scoped to this repository or a repository secret; do not copy short-lived installation tokens into other secrets. The agent identifies its own issues and PRs by publisher identity, so changing the publisher requires a plan for existing items.

The agent has read-oriented GitHub access. A separate publisher validates proposed writes and rechecks live repository state; threat detection gates publication. Review generated PRs and protect the default branch. The publisher's permissions and GitHub rules, not prompt instructions alone, are the security boundary.

## Maintenance and validation

Edit workflow Markdown sources, then regenerate the GitHub Actions files with `gh aw compile maintainer-agent maintainer-agent-discuss maintainer-agent-fix` (gh-aw v1.2.2). Review changes before using `--approve`. Commit source and generated locks together.

The compiler reports a shared dispatch-concurrency warning and an `artipacked` warning for a deliberately persisted read-only checkout token used by PR publication. Review these warnings and token permissions when changing the workflows or compiler.

Run `node --test agent/maintainer/*.test.cjs` for the agent's local tests. The **Maintainer agent tests** workflow also runs them on pull requests with read-only permissions. Live testing is still needed for GitHub App configuration, actual publication, rulesets and memory behavior. See workflow run logs and `gh aw audit <run-id>` for failures.

The agent uses `agent/maintainer/areas.json` and the manual workflow dropdown to select discovery areas. Update both if CLI areas change, then compile and run the local tests. The `memory/repo-assist-memory` branch holds the agent's state; do not delete or manually modify it during normal operation.

To pause the agent, disable the main, discussion, and fix workflows and cancel active runs if needed. This does not undo published issues, PRs, labels or memory.
