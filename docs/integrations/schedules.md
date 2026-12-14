---
description: "Run unc tasks on a schedule, such as a dependency check every Monday morning, with a loop on the Schedule trigger."
---

# Schedules

A schedule is a [loop](/concepts/loops) that creates a task at set times, such as a dependency check every Monday morning. Each run is an ordinary task, set up from the loop.

## Create a schedule

In **Project → Loops**, create a loop with the **Schedule** trigger and set:

- **Cron**: a five-field expression for minute, hour, day, month, and weekday, such as `0 9 * * MON`. The editor shows the schedule in words under the field.
- **Timezone**: an IANA name, such as `Europe/London`. It defaults to your browser's timezone.
- **Prior run still open**: what happens when a run is due and the previous one hasn't closed. See [Overlapping runs](#overlapping-runs).

**Next 3 runs** previews the upcoming times in the schedule's timezone. Daylight saving can move a run. If a run falls in the hour the clocks skip, the preview shows when it actually runs.

A schedule needs a workflow whose tasks finish, so a Collab or goal workflow can't run on one. It also needs a fixed runtime, because no person triggers the run. The task runs as the loop's **Run as** member.

To put the run's time in the task, use `{payload.nominalFireAt}`, the planned run time. `{payload.scheduleId}` identifies the schedule.

## Overlapping runs

**Prior run still open** picks what a due run does while the previous run of the same schedule is open:

| Option        | What happens                                                                            |
| ------------- | --------------------------------------------------------------------------------------- |
| **Skip**      | No task is created. The loop's **Events** records the skipped run. This is the default. |
| **Parallel**  | Another task starts alongside the open one.                                             |
| **Follow up** | The open task gets the loop's **Repeats** message instead of a new task.                |

**Follow up** needs a **Dedupe key** and **Repeats** turned on with a message. The editor turns on **Repeats** when you pick it. **Skip** and **Parallel** refuse a dedupe key.

## Missed runs and edits

If unc was down when runs were due, it creates one task for the latest missed run when it comes back, then waits for the next scheduled time.

Saving a change to the schedule restarts it from the next run after now. Runs missed before the save are dropped. Disabling the loop stops new runs. Tasks already created keep running.

Open the loop's **Events** to see each run and why it was skipped or failed. **Test match** creates no task and doesn't move the schedule. The **Schedule** tab in the left sidebar shows when each loop runs next.

## Examples

### Nightly log check

Every morning, an agent reads the night's production logs and reports new errors in Slack. The runtime needs access to your logs, for example through an MCP server or a CLI with its credentials in the runtime env.

- **Cron:** `0 6 * * *`, in your team's timezone.
- **Prior run still open:** **Skip**.
- **Title:** `Log check for {payload.nominalFireAt}`.
- **Brief:** `Read the production logs for the 24 hours before {payload.nominalFireAt}. List errors that are new or more frequent than usual, with a sample log line and a count for each. If nothing changed, say so in one line.`
- **Result:** **Other**.
- **Channels:** your team's Slack channel, with **Result** checked. The channel shows up once the project is added to the [Slack workspace](/integrations/slack#projects).

### Weekly dependency update

Every Monday, an agent updates dependencies and opens a pull request:

- **Cron:** `0 7 * * MON`.
- **Prior run still open:** **Skip**. While last week's pull request is still open, no new one starts.
- **Title:** `Dependency update`.
- **Brief:** `Update dependencies to their latest compatible versions. Run the tests and fix what the updates break. Read the changelog of each update. If one has breaking changes, ask me before you apply it. List each update in the Result.`
- **Result:** **Code**, with **Base branch** `main`.

The agent's questions go to the loop's **Run as** member.
