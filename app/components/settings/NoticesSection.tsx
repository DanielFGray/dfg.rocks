import { Effect } from "effect";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../../lib/api.js";
import { getErrorMessage } from "../../lib/errors.js";
import {
  noticeChannelLabels,
  noticeKindLabels,
  NoticeKind,
  type NoticeSetting,
} from "../../../shared/notices.js";
import { Card } from "../ui/Card.js";
import { Switch } from "../ui/Switch.js";
import { PushDeviceRow } from "./PushDeviceRow.js";

const noticeSettingsQuery = {
  queryKey: ["notice-settings"],
  queryFn: () => Effect.runPromise(api.notices.myNoticeSettings()),
};

/** The user's notices on the settings page: one switch per kind of notice and channel. */
export function NoticesSection() {
  const queryClient = useQueryClient();
  const { data, isPending, isError } = useQuery(noticeSettingsQuery);
  const save = useMutation({
    mutationFn: (setting: NoticeSetting) =>
      Effect.runPromise(api.notices.setMyNoticeSetting({ payload: setting })),
    onSuccess: (saved) =>
      queryClient.setQueryData(noticeSettingsQuery.queryKey, (settings: typeof data) =>
        settings?.map((setting) =>
          setting.kind === saved.kind && setting.channel === saved.channel ? saved : setting,
        ),
      ),
  });

  return (
    <Card data-testid="notice-settings" className="mb-8">
      <h2 className="mb-4 text-xl font-semibold tracking-tight">Notifications</h2>
      {isPending ? (
        <p className="text-muted">Loading...</p>
      ) : isError ? (
        <p className="text-muted">Your notification settings could not be loaded.</p>
      ) : (
        <div className="flex flex-col gap-4">
          {NoticeKind.literals.map((kind) => (
            <div key={kind} className="flex flex-wrap items-center justify-between gap-3">
              <span className="font-medium">{noticeKindLabels[kind]}</span>
              <div className="flex gap-6">
                {data
                  .filter((setting) => setting.kind === kind)
                  .map((setting) => (
                    <Switch
                      key={setting.channel}
                      isSelected={setting.enabled}
                      isDisabled={save.isPending}
                      onChange={(enabled) => save.mutate({ ...setting, enabled })}
                      data-testid={`notice-${kind}-${setting.channel}`}
                    >
                      {noticeChannelLabels[setting.channel]}
                    </Switch>
                  ))}
              </div>
            </div>
          ))}
        </div>
      )}
      <PushDeviceRow />
      {save.isError ? (
        <p role="alert" className="mt-4 text-sm text-red-600 dark:text-red-400">
          {getErrorMessage(save.error, "Could not save the setting.")}
        </p>
      ) : null}
    </Card>
  );
}
