import type {
  ApprovalRecord,
  CanonicalMessage,
  TrajectoryStep,
  ToolCallRecord,
} from "@kasitek/evals-contracts";

export function trajectoryFrom(
  transcript: readonly CanonicalMessage[],
  toolCalls: readonly ToolCallRecord[],
  approvals: readonly ApprovalRecord[] = [],
): TrajectoryStep[] {
  const steps: TrajectoryStep[] = [];
  for (const message of transcript) {
    steps.push({
      type: "message",
      role: message.role,
      content: message.content,
      ...(message.name ? { name: message.name } : {}),
    });
    if (message.toolCalls?.length) {
      for (const call of message.toolCalls) {
        steps.push({
          type: "tool_call",
          callId: call.id,
          name: call.name,
          arguments: call.arguments,
          ...(call.result !== undefined ? { result: call.result } : {}),
          ...(call.status ? { status: call.status } : {}),
        });
      }
    }
  }
  const seen = new Set(steps.filter((step) => step.type === "tool_call").map((step) => step.callId));
  for (const call of toolCalls) {
    if (seen.has(call.id)) continue;
    steps.push({
      type: "tool_call",
      callId: call.id,
      name: call.name,
      arguments: call.arguments,
      ...(call.result !== undefined ? { result: call.result } : {}),
      ...(call.status ? { status: call.status } : {}),
    });
  }
  for (const approval of approvals) {
    steps.push({
      type: "approval",
      name: approval.toolName,
      status: approval.decision,
      ...(approval.arguments ? { arguments: approval.arguments } : {}),
    });
  }
  return steps;
}
