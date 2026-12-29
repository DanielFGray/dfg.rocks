import { useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";

let sharedEventSource: EventSource | null = null;

export function useRealtimeSync(enabled = true, activeStudentId?: string | null) {
  const queryClient = useQueryClient();

  useEffect(() => {
    if (!enabled) return;
    if (sharedEventSource) return;

    const es = new EventSource("/api/events", { withCredentials: true });
    sharedEventSource = es;

    es.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data);
        const queryKeys = Array.isArray(data.queryKeys) ? data.queryKeys : [];
        for (const key of queryKeys) {
          void queryClient.invalidateQueries({ queryKey: key });
        }
      } catch {
        // Ignore malformed messages
      }
    };

    es.onerror = () => {
      if (es.readyState === EventSource.CLOSED && sharedEventSource === es) {
        sharedEventSource = null;
      }
    };

    return () => {
      if (sharedEventSource === es) {
        es.close();
        sharedEventSource = null;
      }
    };
  }, [enabled, activeStudentId, queryClient]);
}
