---
description: "Validators review a unc task's plan and its Result. Each check is a pass run by an agent of a validator role."
---

# Validation

A validator checks a task's work at two points: the plan, and the Result. Each check is a **pass**, run by an agent of a [validator role](/concepts/roles#validator). Validators come from the task's workflow, and you can add more to a task.

## What a validator checks

- **The plan.** The validator reviews one exact plan revision against the code it touches. This happens before the plan goes to you for approval. With approval off, it happens before the work starts.
- **The Result.** The validator works in a checkout of the exact Result commit. It reads the diff and the changed files, then builds and runs the tests. In a project with a repository, the pull request opens only after validation passes.

A pass belongs to the revision or attempt it reviewed. When the coordinator submits again, the new submission gets its own review.

On a solo task with memory on, the validator also reviews the coordinator's memory changes.

## Validation effort

**Validation effort** sets how many passes run without anyone asking for them:

| Effort     | Passes                                                                                |
| ---------- | ------------------------------------------------------------------------------------- |
| **Off**    | None                                                                                  |
| **Light**  | One on the plan and one on the Result                                                 |
| **Medium** | Up to 2 each on the plan and the Result, with re-checks of BLOCKER and MAJOR findings |
| **Full**   | Up to 4 each. The task fails if BLOCKER or MAJOR findings remain after the last pass  |

A task that starts without a plan, such as a collab, gets passes on its Results only.

When the passes run out at **Light** or **Medium**, the task goes on, and the open findings close. **Full** is the only level that ends in a verdict.

Your **Validation effort** in Profile settings is preselected for new tasks. Change it per task with **Validate** in the task's setup, or from the task sidebar. A loop sets it with **Validate**. The control appears only when the task's workflow has a validator role.

Goals work differently. See [Goals](#goals).

## Findings

A validator reports each defect as a finding:

- **BLOCKER** and **MAJOR** hold the plan or Result.
- **MINOR** is advice. It still holds the plan or Result until the coordinator fixes it or declines it with its reasons.

Before the coordinator submits again, it decides every open finding. It marks the finding fixed, or won't fix with its reasons, or turns it into a question for you with 2 to 4 options. On resubmission, BLOCKER and MAJOR findings, and the ones you answered, go back to the validator that reported them. The validator closes each one or reports it again.

## Your part

- **Answer questions.** A finding the coordinator turned into a question appears as a card above the chat composer. Pick an option, with an optional note, or write your own answer.
- **Comment or reject.** Every open finding has **Comment** and **Reject**. A comment goes to the coordinator and the validators, and the coordinator decides the finding again before its next plan or Result reaches you. Reject closes the finding, and nobody has to fix it.
- **Ask for a pass.** Mention a validator in the task chat. It reviews the plan while the task is planning and the Result otherwise. This works with effort **Off**, and does not count against the effort's passes.
- **Stop validation.** **Cancel validation** stops the running review and sets the effort to **Off**.

## Goals

A [goal](/concepts/goals) has no validation effort of its own.

- **The goal's plan** gets no automatic pass. You or the goalie can ask for one with **Validate** on the plan. The findings go to the goalie, and approving the plan stays with you.
- **The goal's Result** is not validated. Its children already were.
- **Each child** is reviewed twice. First, its own validators check it at the child's effort and report to the child's coordinator. Then the goalie has validators from the goal workflow check its Result, and decides from their findings whether to merge the child or send it back.

In the goal's setup, each child workflow the goalie may use has its own validation effort.
For a child the goalie manages, the goalie takes your place: the child coordinator's questions about findings go to the goalie, which answers or rejects them. A question that goes beyond the goal comes to you. For a child that members manage, questions come to you.

After five reviewed attempts, the goalie can no longer send a child back. It accepts the child, cancels it, or replaces it with a new child that starts from the last Result.
