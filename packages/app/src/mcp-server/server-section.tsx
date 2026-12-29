import { useCallback, useId, useMemo, useState, type ReactNode } from "react";
import { View } from "react-native";
import Cable from "lucide-react-native/icons/cable";
import Copy from "lucide-react-native/icons/copy";
import Globe from "lucide-react-native/icons/globe";
import Link from "lucide-react-native/icons/link";
import Monitor from "lucide-react-native/icons/monitor";
import Network from "lucide-react-native/icons/network";
import Server from "lucide-react-native/icons/server";
import { useMutation } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import type { McpServerStatus } from "@getpaseo/protocol/messages";
import type { TunnelProviderInfo } from "@getpaseo/protocol/tunnels";
import { AppearanceText as Text } from "@/appearance/text";
import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import {
  SettingsAddRow,
  SettingsCard,
  SettingsDetailRow,
  SettingsRow,
  SettingsRowMenu,
  SettingsSection,
  SettingsSwitch,
  type SettingsRowHintStatus,
} from "@/components/settings";
import { Alert as InlineAlert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { DensityIcon } from "@/components/ui/density-icon";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { DropdownTrigger } from "@/components/ui/dropdown-trigger";
import { Field, FormTextInput } from "@/components/ui/form-field";
import { StatusBadge, type StatusBadgeVariant } from "@/components/ui/status-badge";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useHostQuery } from "@/data/host-query";
import { TunnelProviderMenuItems, type TunnelProvidersLoad } from "@/tunnels/provider-picker";
import { ConnectAppSheet } from "./connect-app-sheet";
import { useMcpServer } from "./host";
import type { McpServerConfigPatch, McpServerModel } from "./model";
import { useCopy } from "./parts";
import {
  customMcpUrl,
  customUrlOrigin,
  hostMcpUrls,
  mcpUrlKind,
  tunnelView,
  type TunnelView,
} from "./presentation";

const serverIcon = <DensityIcon icon={Server} size="md" color="foregroundMuted" />;
const connectIcon = <DensityIcon icon={Cable} size="md" color="foregroundMuted" />;
const localIcon = <DensityIcon icon={Monitor} size="md" color="foregroundMuted" />;
const networkIcon = <DensityIcon icon={Network} size="md" color="foregroundMuted" />;
const tunnelIcon = <DensityIcon icon={Globe} size="md" color="foregroundMuted" />;
const customUrlIcon = <DensityIcon icon={Link} size="md" color="foregroundMuted" />;

function serverBadge(
  enabled: boolean,
  t: TFunction,
): { label: string; variant: StatusBadgeVariant } {
  if (enabled) {
    return { label: t("mcpServer.server.statusListening"), variant: "success" };
  }
  return { label: t("mcpServer.server.statusStopped"), variant: "muted" };
}

export function ServerSection({
  model,
  status,
  signInSupported,
}: {
  model: McpServerModel;
  status: McpServerStatus;
  signInSupported: boolean;
}) {
  const { t } = useTranslation();
  const [connecting, setConnecting] = useState(false);
  const openConnect = useCallback(() => setConnecting(true), []);
  const closeConnect = useCallback(() => setConnecting(false), []);
  const offline = useMcpServer(model).host !== "online";
  const configure = useMutation({
    mutationFn: (patch: McpServerConfigPatch) => model.configure(patch),
  });
  const { mutate } = configure;
  const setEnabled = useCallback((enabled: boolean) => mutate({ enabled }), [mutate]);
  const enabled =
    configure.isPending && configure.variables?.enabled !== undefined
      ? configure.variables.enabled
      : status.enabled;
  const badge = serverBadge(status.enabled, t);
  const statusBadge = useMemo(
    () => (
      <StatusBadge
        size="xs"
        label={badge.label}
        variant={badge.variant}
        testID="mcp-server-status"
      />
    ),
    [badge.label, badge.variant],
  );

  return (
    <SettingsSection title={t("mcpServer.server.section")}>
      <SettingsCard>
        <SettingsSwitch
          leading={serverIcon}
          label={t("mcpServer.server.enable")}
          hint={t("mcpServer.server.enableHint")}
          labelAccessory={statusBadge}
          value={enabled}
          onValueChange={offline || configure.isPending ? undefined : setEnabled}
          disabled={offline || configure.isPending}
          error={
            configure.error
              ? t("mcpServer.server.saveFailed", { message: configure.error.message })
              : undefined
          }
          testID="mcp-server-enabled"
        />
        {status.mcpUrls.length > 0 ? (
          <SettingsDetailRow
            leading={connectIcon}
            label={t("mcpServer.guides.connect")}
            hint={t("mcpServer.guides.connectHint")}
            onPress={openConnect}
            testID="mcp-server-connect-app"
          />
        ) : null}
      </SettingsCard>
      <ConnectAppSheet
        model={model}
        status={status}
        signInSupported={signInSupported}
        visible={connecting}
        onClose={closeConnect}
      />
    </SettingsSection>
  );
}

/** Every address a client can use: this host's own URLs, the tunnel, and the custom URL. */
export function UrlsSection({
  serverId,
  model,
  status,
}: {
  serverId: string;
  model: McpServerModel;
  status: McpServerStatus;
}) {
  const { t } = useTranslation();
  const [editingCustomUrl, setEditingCustomUrl] = useState(false);
  const openCustomUrl = useCallback(() => setEditingCustomUrl(true), []);
  const closeCustomUrl = useCallback(() => setEditingCustomUrl(false), []);
  const hostUrls = hostMcpUrls(status);

  return (
    <SettingsSection title={t("mcpServer.urls.section")}>
      <SettingsCard testID="mcp-server-urls">
        {!status.enabled ? <SettingsRow hint={t("mcpServer.urls.none")} /> : null}
        {hostUrls.map((url) => (
          <HostUrlRow key={url} status={status} url={url} />
        ))}
        <TunnelRow serverId={serverId} model={model} status={status} />
        <CustomUrlRow model={model} status={status} onEdit={openCustomUrl} />
      </SettingsCard>
      <CustomUrlSheet
        model={model}
        status={status}
        visible={editingCustomUrl}
        onClose={closeCustomUrl}
      />
    </SettingsSection>
  );
}

function useUrlDisplay(url: string | null, copyTestID?: string) {
  const id = useId();
  const hint = useMemo(
    () =>
      url && (
        <Text nativeID={id} selectable style={styles.url} testID="mcp-server-url-value">
          {url}
        </Text>
      ),
    [id, url],
  );
  const copyButton = url && <CopyUrlButton url={url} valueID={id} testID={copyTestID} />;
  return { hint, copyButton };
}

function CopyUrlButton({
  url,
  valueID,
  testID,
}: {
  url: string;
  valueID: string;
  testID?: string;
}) {
  const { t } = useTranslation();
  const compact = useIsCompactFormFactor();
  const copy = useCopy();
  const onCopy = useCallback(() => copy(url), [copy, url]);
  return (
    <Button
      variant={compact ? "ghost" : "outline"}
      leftIcon={compact ? Copy : undefined}
      onPress={onCopy}
      accessibilityLabel={t("common.actions.copy")}
      accessibilityHint={url}
      aria-describedby={valueID}
      testID={testID}
    >
      {compact ? null : t("common.actions.copy")}
    </Button>
  );
}

function HostUrlRow({ status, url }: { status: McpServerStatus; url: string }) {
  const { t } = useTranslation();
  const local = mcpUrlKind(status, url) === "local";
  const { hint, copyButton } = useUrlDisplay(url);
  return (
    <SettingsRow
      leading={local ? localIcon : networkIcon}
      label={t(local ? "mcpServer.urls.local" : "mcpServer.urls.network")}
      hint={hint}
      testID="mcp-server-url"
    >
      {copyButton}
    </SettingsRow>
  );
}

function useTunnelProviders(serverId: string) {
  const providers = useHostQuery({
    serverId,
    queryKey: ["mcp-server-tunnel-providers", serverId],
    read: async (hostClient) => (await hostClient.listTunnelProviders()).providers,
    staleTimeMs: 30_000,
    dataShape: "list",
  });
  const load = useMemo<TunnelProvidersLoad>(() => {
    if (providers.isError) return { status: "error", message: providers.error.message };
    if (!providers.data) return { status: "loading" };
    return { status: "ready", providers: providers.data };
  }, [providers.data, providers.error, providers.isError]);
  const { refetch } = providers;
  const retry = useCallback(() => {
    void refetch();
  }, [refetch]);
  return { load, retry, list: providers.data };
}

function providerLabel(
  providers: readonly TunnelProviderInfo[] | undefined,
  providerId: string,
): string {
  return providers?.find((provider) => provider.id === providerId)?.label ?? providerId;
}

interface TunnelRowContent {
  label: string;
  hint?: string;
  hintStatus?: SettingsRowHintStatus;
  error?: string;
}

function tunnelRowContent(view: TunnelView, provider: string, t: TFunction): TunnelRowContent {
  const label = t("mcpServer.urls.tunnel");
  switch (view.kind) {
    case "none":
      return {
        label,
        hint: t(
          view.requiresAuth ? "mcpServer.urls.tunnelRequiresAuth" : "mcpServer.urls.tunnelHint",
        ),
      };
    case "waiting":
      return { label, hint: t("mcpServer.urls.tunnelOpensWhenOn", { provider }) };
    case "connecting":
      return {
        label: view.url ?? label,
        hint: t(
          view.reconnecting
            ? "mcpServer.urls.tunnelReconnecting"
            : "mcpServer.urls.tunnelConnecting",
        ),
        hintStatus: "busy",
      };
    case "ready":
      return {
        label: `${label} · ${view.ephemeral ? t("mcpServer.urls.tunnelEphemeral", { provider }) : provider}`,
      };
    case "failed":
      return {
        label,
        hint: t("mcpServer.urls.tunnelFailed"),
        error: view.error ?? undefined,
      };
  }
}

/**
 * The tunnel in every state: a provider picker when none is set, then connecting, the HTTPS URL,
 * or the provider's error with Retry. The menu stops a tunnel in any state.
 */
function TunnelRow({
  serverId,
  model,
  status,
}: {
  serverId: string;
  model: McpServerModel;
  status: McpServerStatus;
}) {
  const { t } = useTranslation();
  const offline = useMcpServer(model).host !== "online";
  const providers = useTunnelProviders(serverId);
  const choose = useMutation({
    mutationFn: (tunnelProviderId: string | null) => model.configure({ tunnelProviderId }),
  });
  const { mutate } = choose;
  const selectProvider = useCallback(
    (tunnelProviderId: string) => {
      if (!offline) mutate(tunnelProviderId);
    },
    [mutate, offline],
  );
  const stop = useCallback(() => {
    if (!offline) mutate(null);
  }, [mutate, offline]);

  const saved = tunnelView(status);
  // From the moment a provider is chosen or retried, the row shows the tunnel connecting.
  const openingProviderId = choose.isPending ? (choose.variables ?? null) : null;
  const view: TunnelView =
    openingProviderId && (saved.kind === "none" || saved.kind === "failed")
      ? { kind: "connecting", providerId: openingProviderId, url: null, reconnecting: false }
      : saved;
  const failedProviderId = view.kind === "failed" ? view.providerId : null;
  const { hint, copyButton } = useUrlDisplay(
    view.kind === "ready" ? view.url : null,
    "mcp-server-tunnel-copy",
  );
  const retry = useCallback(() => {
    if (failedProviderId) mutate(failedProviderId);
  }, [failedProviderId, mutate]);

  const content = tunnelRowContent(
    view,
    view.kind === "none" ? "" : providerLabel(providers.list, view.providerId),
    t,
  );
  const error = choose.error
    ? t("mcpServer.server.saveFailed", { message: choose.error.message })
    : content.error;

  return (
    <SettingsRow
      leading={tunnelIcon}
      label={content.label}
      hint={hint ?? content.hint}
      hintStatus={content.hintStatus}
      error={error}
      errorTestID="mcp-server-tunnel-error"
      testID="mcp-server-tunnel"
    >
      {view.kind === "none" ? (
        <DropdownMenu key={offline ? "offline" : "online"}>
          <DropdownTrigger
            disabled={offline || view.requiresAuth}
            accessibilityRole="button"
            accessibilityLabel={t("mcpServer.urls.tunnelAdd")}
            testID="mcp-server-tunnel-add"
          >
            {t("mcpServer.urls.tunnelAdd")}
          </DropdownTrigger>
          <DropdownMenuContent side="bottom" align="end" width={280}>
            <TunnelProviderMenuItems
              load={providers.load}
              disabled={offline || choose.isPending}
              onRetry={providers.retry}
              onSelect={selectProvider}
              testID="mcp-server-tunnel"
            />
          </DropdownMenuContent>
        </DropdownMenu>
      ) : (
        <View style={styles.trailing}>
          {copyButton}
          {view.kind === "failed" ? (
            <Button
              variant="outline"
              onPress={retry}
              disabled={offline || choose.isPending}
              testID="mcp-server-tunnel-retry"
            >
              {t("common.actions.retry")}
            </Button>
          ) : null}
          <SettingsRowMenu
            key={offline ? "offline" : "online"}
            label={t("mcpServer.urls.tunnelActions")}
            disabled={offline || choose.isPending}
            testID="mcp-server-tunnel-menu"
          >
            <DropdownMenuItem disabled={offline} onSelect={stop} testID="mcp-server-tunnel-stop">
              {t("mcpServer.urls.tunnelStop")}
            </DropdownMenuItem>
          </SettingsRowMenu>
        </View>
      )}
    </SettingsRow>
  );
}

/** The owner's own address in front of this host: an add row until set, then the URL. */
function CustomUrlRow({
  model,
  status,
  onEdit,
}: {
  model: McpServerModel;
  status: McpServerStatus;
  onEdit(): void;
}) {
  const { t } = useTranslation();
  const offline = useMcpServer(model).host !== "online";
  const remove = useMutation({
    mutationFn: () => model.configure({ publicUrl: null }),
  });
  const { mutate } = remove;
  const removeUrl = useCallback(() => mutate(), [mutate]);
  // While the server is off there is no MCP URL yet, so the row shows the address the owner saved.
  const mcpUrl = customMcpUrl(status);
  const { hint, copyButton } = useUrlDisplay(
    mcpUrl ?? status.publicUrl,
    "mcp-server-public-url-copy",
  );

  if (!status.publicUrl) {
    return (
      <SettingsAddRow
        label={t("mcpServer.urls.customUrlAdd")}
        onPress={onEdit}
        disabled={offline}
        testID="mcp-server-public-url-add"
      />
    );
  }
  return (
    <SettingsRow
      leading={customUrlIcon}
      label={t("mcpServer.urls.customUrl")}
      hint={hint}
      error={
        remove.error
          ? t("mcpServer.server.saveFailed", { message: remove.error.message })
          : undefined
      }
      testID="mcp-server-public-url"
    >
      <View style={styles.trailing}>
        {mcpUrl ? copyButton : null}
        <SettingsRowMenu
          key={offline ? "offline" : "online"}
          label={t("mcpServer.urls.customUrlActions")}
          disabled={offline || remove.isPending}
          testID="mcp-server-public-url-menu"
        >
          <DropdownMenuItem
            disabled={offline}
            onSelect={onEdit}
            testID="mcp-server-public-url-edit"
          >
            {t("mcpServer.urls.customUrlEdit")}
          </DropdownMenuItem>
          <DropdownMenuItem
            disabled={offline}
            onSelect={removeUrl}
            testID="mcp-server-public-url-remove"
          >
            {t("mcpServer.urls.customUrlRemove")}
          </DropdownMenuItem>
        </SettingsRowMenu>
      </View>
    </SettingsRow>
  );
}

function EditSheet({
  title,
  visible,
  onClose,
  children,
  testID,
}: {
  title: string;
  visible: boolean;
  onClose(): void;
  children: ReactNode;
  testID: string;
}) {
  const header = useMemo<SheetHeader>(() => ({ title }), [title]);
  return (
    <AdaptiveModalSheet
      header={header}
      visible={visible}
      onClose={onClose}
      desktopMaxWidth={440}
      testID={testID}
    >
      {visible ? children : null}
    </AdaptiveModalSheet>
  );
}

function CustomUrlSheet({
  model,
  status,
  visible,
  onClose,
}: {
  model: McpServerModel;
  status: McpServerStatus;
  visible: boolean;
  onClose(): void;
}) {
  const { t } = useTranslation();
  return (
    <EditSheet
      title={t("mcpServer.urls.customUrl")}
      visible={visible}
      onClose={onClose}
      testID="mcp-server-public-url-sheet"
    >
      <CustomUrlForm model={model} status={status} onDone={onClose} />
    </EditSheet>
  );
}

function CustomUrlForm({
  model,
  status,
  onDone,
}: {
  model: McpServerModel;
  status: McpServerStatus;
  onDone(): void;
}) {
  const { t } = useTranslation();
  const offline = useMcpServer(model).host !== "online";
  const [url, setUrl] = useState(status.publicUrl ?? "");
  const [submitted, setSubmitted] = useState(false);
  const origin = customUrlOrigin(url);
  const save = useMutation({
    mutationFn: (publicUrl: string) => model.configure({ publicUrl }),
    onSuccess: onDone,
  });
  const { mutate } = save;
  const disabled =
    offline || save.isPending || !url.trim() || (origin === status.publicUrl && origin !== null);
  const invalid = submitted && !!url.trim() && !origin;
  const submit = useCallback(() => {
    if (disabled) return;
    if (!origin) {
      setSubmitted(true);
      return;
    }
    mutate(origin);
  }, [disabled, mutate, origin]);
  return (
    <View style={styles.stack}>
      {offline ? (
        <InlineAlert
          size="sm"
          variant="warning"
          title={t("mcpServer.unavailable")}
          testID="mcp-server-public-url-offline"
        />
      ) : null}
      <Field
        label={t("mcpServer.urls.customUrl")}
        hint={t("mcpServer.urls.customUrlHint")}
        error={invalid ? t("mcpServer.urls.customUrlInvalid") : null}
        errorTestID="mcp-server-public-url-error"
      >
        <FormTextInput
          initialValue={status.publicUrl ?? ""}
          onChangeText={setUrl}
          onSubmitEditing={submit}
          returnKeyType="done"
          editable={!save.isPending}
          invalid={invalid}
          monospace
          placeholder={t("mcpServer.urls.customUrlPlaceholder")}
          accessibilityLabel={t("mcpServer.urls.customUrl")}
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="url"
          testID="mcp-server-public-url-input"
        />
      </Field>
      {origin ? (
        <Field label={t("mcpServer.connect.url")} testID="mcp-server-public-url-preview">
          <Text selectable style={styles.url}>
            {origin}/mcp
          </Text>
        </Field>
      ) : null}
      {save.error && save.variables === origin ? (
        <InlineAlert
          size="sm"
          variant="error"
          title={t("mcpServer.server.saveFailed", { message: save.error.message })}
        />
      ) : null}
      <Button
        variant="default"
        onPress={submit}
        loading={save.isPending}
        disabled={disabled}
        testID="mcp-server-public-url-save"
      >
        {t("common.actions.save")}
      </Button>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  url: {
    color: theme.colors.foregroundMuted,
    fontFamily: theme.fontFamily.mono,
    fontSize: theme.fontSize.sm,
    marginTop: theme.spacing[1],
    writingDirection: "ltr",
  },
  stack: { gap: theme.spacing[4] },
  trailing: { flexDirection: "row", alignItems: "center", gap: theme.spacing[2] },
}));
