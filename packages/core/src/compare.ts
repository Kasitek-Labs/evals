import type { Comparison, ComparisonTask, RunSummary } from "@kasitek/evals-contracts";

export type { Comparison, ComparisonTask } from "@kasitek/evals-contracts";

export function compareSummaries(summaries: RunSummary[]): Comparison {
  if (summaries.length < 2) throw new Error("Compare requires at least two run summaries");
  const taskIds = new Set<string>();
  for (const summary of summaries) for (const task of summary.tasks) taskIds.add(task.taskId);
  const tasks: ComparisonTask[] = [...taskIds].sort().map((taskId) => {
    const first = summaries.flatMap((summary) => summary.tasks).find((task) => task.taskId === taskId);
    return {
      taskId,
      title: first?.title ?? taskId,
      results: summaries.map((summary) => {
        const task = summary.tasks.find((candidate) => candidate.taskId === taskId);
        return {
          runId: summary.runId,
          passed: task?.passed ?? 0,
          attempts: task?.attempts ?? 0,
          passAtK: task?.passAtK ?? 0,
          passPowerK: task?.passPowerK ?? 0,
          hardGateViolations: task?.hardGateViolations ?? 0,
        };
      }),
    };
  });
  return {
    runs: summaries.map((summary) => ({
      runId: summary.runId,
      targetId: summary.targetId,
      passAt1: summary.passAt1,
      passAtK: summary.passAtK,
      passPowerK: summary.passPowerK,
      meanScore: summary.meanScore,
    })),
    tasks,
  };
}
