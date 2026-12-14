---
description: "A goal is a unc task that splits a larger objective into child coding tasks and merges each finished child into one goal branch."
---

# Goals

A **goal** is a task that runs other coding tasks. A regular task ends at one branch and one pull request. A goal splits a larger objective into child tasks and merges each finished child into its own goal branch. It keeps going until the objective is met and you sign it off.

All of a goal's children work in one project and merge into one goal branch. To run tasks across several projects or branches, use a [collab](/concepts/collab).

Goals keep long-running work coherent. A child's coordinator sees only its own task and focuses on implementation details. The goalie holds the shape of the whole feature and every decision you made with it. It judges each child's Result against the goal and writes the validation assignment from that view. It can have several validators check one Result, each with its own focus, such as performance or security. At each pivot point of the approved goal plan, it also runs a drift check: a validation that compares the work so far with the plan. These checks keep a result that takes days to build consistent with what you agreed on.

## The goalie

The goal's coordinator is the **goalie**. It agrees on a concrete target and a plan with you, then carries out the plan through child tasks, a few at a time. It starts a child only when the work that child depends on is already merged into the goal branch.

A goal can run for days, so the goalie keeps its own context small. It doesn't read code, review diffs, or run the app. It asks other agents to explore, delegates implementation to children, and delegates checks to validators.

## Children

A child is a regular task that the goalie creates. It runs a standard workflow. The **Subtasks** setting on the goal limits which workflows the goalie can choose.

A child branches off the goal branch and starts on the goalie's runtime. It doesn't push its branch or open a pull request. The goalie merges its commits locally. Children count toward the runtime's [agent limit](/concepts/runtimes#agent-limit), so a child waits for a free slot when the limit is reached.

The goalie decides two things for each child:

- **Plan approval.** By default the child submits a plan before it executes. The goalie turns this off for children that no other child depends on.
- **Who manages it.** A goalie-managed child starts at once. The goalie reviews it. A member-managed child waits in setup until a member starts it. Members approve its Result before the goalie merges it.

The goalie can edit a child until it starts, and cancel it at any point before it finishes. A failed child doesn't fail the goal. The goalie recovers what the child finished and plans a replacement.

Children can create tasks of their own. The goalie sorts each one into the goal, cancels it, or moves it to your backlog after asking you. A task on your backlog outlives the goal.

## Checking a child

When a child submits a Result, the goalie has validators from the goal workflow check it, up to three at a time. Validators test whole flows end to end. The goalie merges only on their verdict. Then it does one of two things:

- Merges the child branch into the goal branch and accepts the child.
- Requests changes from the child, with an assignment that says what to fix.

If the merge conflicts, the goalie aborts it and sends the conflict back to the child as a change request. It never resolves a conflict itself.

A child gets five reviewed attempts at a Result. After that, the goalie accepts it, asks you, or starts a replacement child from the last attempt's branch.

## Finishing a goal

The goalie reports progress as a percentage with a short note. You get the note as a notification. The percentage can go down when the goalie finds more work than it expected.

Reporting 100% says the goal is reached. unc refuses it while any child is still running, or while a task under the goal is waiting to be sorted. Once unc accepts it, the goal enters review and unc opens the goal branch's pull request. The pull request opens only at this point, so its CI runs once, on the finished goal.

The goalie then submits the goal Result, which is validated like any other Result. You sign it off in review. To do more work from review, the goalie lowers the percentage. The goal returns to execution, and any submitted Result is withdrawn.

If you return the goal to planning, children that are already running keep their plans. New children and queued validations wait until the new plan is approved.

## Memory and documents

Memory and document changes inside a goal stay private to it. When the goalie accepts a child, the child's changes land in the goal's own copy, which only the goal and its children see. When you accept the goal, unc publishes those changes to the project. Every agent sees them from then on.

Cancelling a goal, or archiving it after an error, discards its private changes. Changes published earlier stay. See [Where memory writes go](/concepts/memory#where-memory-writes-go).
