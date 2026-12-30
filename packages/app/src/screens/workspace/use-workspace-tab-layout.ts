import { useMemo } from "react";
import { useViewportSnapshot } from "@/shell-layout/viewport-context";
import {
  computeWorkspaceTabLayout,
  resolveWorkspaceTabLayoutViewportWidth,
  type WorkspaceTabLayoutMetrics,
  type WorkspaceTabLayoutResult,
} from "@/screens/workspace/workspace-tab-layout";

interface UseWorkspaceTabLayoutInput {
  tabCount: number;
  viewportWidthOverride?: number | null;
  metrics: WorkspaceTabLayoutMetrics;
  compact: boolean;
}

interface UseWorkspaceTabLayoutResult {
  layout: WorkspaceTabLayoutResult;
}

export function useWorkspaceTabLayout(
  input: UseWorkspaceTabLayoutInput,
): UseWorkspaceTabLayoutResult {
  const { width: viewportWidth } = useViewportSnapshot();
  const override = input.viewportWidthOverride;
  const resolvedViewportWidth = resolveWorkspaceTabLayoutViewportWidth(
    typeof override === "number" && override > 0 ? override : viewportWidth,
    input.tabCount,
    input.metrics,
    input.compact,
  );

  const layout = useMemo(
    () =>
      computeWorkspaceTabLayout({
        viewportWidth: resolvedViewportWidth,
        tabCount: input.tabCount,
        metrics: input.metrics,
        compact: input.compact,
      }),
    [input.compact, input.metrics, input.tabCount, resolvedViewportWidth],
  );

  return {
    layout,
  };
}
