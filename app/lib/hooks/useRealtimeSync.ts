import { useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";

const firstReopenMillis = 1_000;
const maxReopenMillis = 30_000;

export function useRealtimeSync(enabled = true, activeStudentId?: string | null) {
  const queryClient = useQueryClient();

  useEffect(() => {
    if (!enabled) return;

    let source: EventSource;
    let reopenTimer: ReturnType<typeof setTimeout> | undefined;
    let reopenMillis = firstReopenMillis;

    const open = () => {
      source = new EventSource("/api/events", { withCredentials: true });

      source.onmessage = (event) => {
        reopenMillis = firstReopenMillis;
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

      // The browser retries a dropped connection itself. An HTTP error response, such as a
      // proxy's 502 during a restart, closes the source for good, so open a new one. Its first
      // message refetches what changed meanwhile.
      source.onerror = () => {
        if (source.readyState !== EventSource.CLOSED) return;
        reopenTimer = setTimeout(open, reopenMillis);
        reopenMillis = Math.min(reopenMillis * 2, maxReopenMillis);
      };
    };

    open();

    return () => {
      clearTimeout(reopenTimer);
      source.close();
    };
  }, [enabled, activeStudentId, queryClient]);
}
