import { isFollowUpClosed } from "@t3tools/client-runtime/state/follow-ups";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  FollowUp,
  FollowUpId,
  FollowUpType,
  FollowUpFlowWeek,
  FollowUpMap,
} from "@t3tools/contracts/followUps";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { msg, T, useGT, useMessages } from "gt-react";
import { ListTodoIcon, PlugZapIcon } from "lucide-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { isElectron } from "~/env";
import type { MessageResolver } from "~/i18n/messages";
import { cn } from "~/lib/utils";
import { environmentIdsKey } from "~/state/environmentAtomList";
import { useEnvironments } from "~/state/environments";
import {
  allFollowUpSnapshotsAtom,
  followUpHomesAtom,
  openFollowUpSnapshotsAtom,
} from "~/state/followUps";
import { formatEnvironmentQueryError } from "~/state/query";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { Separator } from "../ui/separator";
import { SidebarInset } from "../ui/sidebar";
import { Skeleton } from "../ui/skeleton";
import { Switch } from "../ui/switch";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
  WorkspaceBreadcrumbText,
} from "../WorkspaceBreadcrumb";
import { WorkspacePageContainer } from "../WorkspacePageContainer";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { FollowUpDetail } from "./FollowUpDetail";
import { FollowUpGraphView } from "./FollowUpGraphView";
import { followUpGraphKey } from "./followUps.logic";
import { FollowUpBoardView } from "./FollowUpBoard";

export interface FollowUpsSearch {
  /** The home environment that keeps `id`; a follow-up link names it. */
  readonly home?: string;
  readonly id?: string;
  readonly closed?: true;
  readonly view?: "graph" | "ideas";
  /** A node on the map the board is filtered to. */
  readonly node?: string;
}

interface FollowUpStore {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly connected: boolean;
  readonly loading: boolean;
  readonly error: string | null;
  readonly followUps: ReadonlyArray<FollowUp>;
  readonly types: ReadonlyArray<FollowUpType>;
  readonly map: FollowUpMap | null;
  readonly flow: ReadonlyArray<FollowUpFlowWeek>;
}

/**
 * The stores the active mode's environments use. Closed follow-ups load only when shown, or
 * when the linked one is not among the open ones.
 */
function useFollowUpStores(selectedId: string | undefined, showClosed: boolean) {
  const m = useMessages();
  const homes = useAtomValue(followUpHomesAtom);
  const { environments } = useEnvironments();
  const connectedIds = homes.flatMap((home) => (home.connected ? [home.environmentId] : []));
  const key = environmentIdsKey(connectedIds);
  const open = useAtomValue(openFollowUpSnapshotsAtom(key));
  const openSnapshots = open.map((result) => AsyncResult.getOrElse(result, () => null));
  const selectedIsOpen = openSnapshots.some((snapshot) =>
    snapshot?.followUps.some((followUp) => followUp.id === selectedId),
  );
  const openSettled = open.every((result) => result._tag !== "Initial");
  const wantClosed = showClosed || (selectedId !== undefined && openSettled && !selectedIsOpen);
  const all = useAtomValue(allFollowUpSnapshotsAtom(wantClosed ? key : ""));
  const stores = homes.map((home): FollowUpStore => {
    const label =
      environments.find((environment) => environment.environmentId === home.environmentId)?.label ??
      home.environmentId;
    const index = connectedIds.indexOf(home.environmentId);
    if (index < 0) {
      return {
        environmentId: home.environmentId,
        label,
        connected: false,
        loading: false,
        error: null,
        followUps: [],
        types: [],
        map: null,
        flow: [],
      };
    }
    // While closed ones load, the open ones stay on screen.
    const result = wantClosed && all[index]?._tag === "Success" ? all[index] : open[index]!;
    const snapshot = AsyncResult.getOrElse(result, () => null);
    return {
      environmentId: home.environmentId,
      label,
      connected: true,
      loading: snapshot === null && result._tag !== "Failure",
      error: result._tag === "Failure" ? formatEnvironmentQueryError(result.cause, m) : null,
      followUps: snapshot?.followUps ?? [],
      types: snapshot?.types ?? [],
      map: snapshot?.map ?? null,
      flow: snapshot?.flow ?? [],
    };
  });
  return { stores, loadingClosed: wantClosed && all.some((result) => result._tag === "Initial") };
}

function storeNote(store: FollowUpStore, resolve: MessageResolver): string | null {
  if (!store.connected) {
    return resolve(
      msg`${{ environment: store.label }} is not connected, so its follow-ups are not shown.`,
    );
  }
  return store.error === null
    ? null
    : resolve(
        msg`Could not load follow-ups from ${{ environment: store.label }}: ${{ error: store.error }}`,
      );
}

/** The store's name when several show, and why it shows nothing. */
function FollowUpStoreHeader(props: {
  readonly store: FollowUpStore;
  readonly showLabel: boolean;
}) {
  const { store } = props;
  const m = useMessages();
  const note = storeNote(store, m);
  return (
    <>
      {props.showLabel ? (
        <div className="flex min-w-0 items-center gap-2 px-3 text-label text-foreground">
          <h2 className="shrink-0">{store.label}</h2>
          <Separator className="min-w-2 flex-1" />
        </div>
      ) : null}
      {note !== null ? (
        <p className="flex items-center gap-2 px-3 text-body text-muted-foreground">
          <PlugZapIcon aria-hidden className="size-4 shrink-0" />
          {note}
        </p>
      ) : null}
    </>
  );
}

function FollowUpStoreList(props: {
  readonly store: FollowUpStore;
  readonly showLabel: boolean;
  readonly showClosed: boolean;
  readonly view: "board" | "ideas";
  readonly node: string | null;
  readonly onSelectNode: (node: string | null) => void;
  readonly selectedId: string | undefined;
  readonly onSelect: (id: FollowUpId) => void;
}) {
  const { store } = props;
  const m = useMessages();
  return (
    <section className="flex flex-col gap-3">
      <FollowUpStoreHeader store={store} showLabel={props.showLabel} />
      {storeNote(store, m) !== null ? null : store.loading ? (
        <div className="flex flex-col gap-2 px-3">
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-full" />
        </div>
      ) : (
        <FollowUpBoardView
          store={store}
          view={props.view}
          showClosed={props.showClosed}
          node={props.node}
          onSelectNode={props.onSelectNode}
          selectedId={props.selectedId}
          onSelect={props.onSelect}
        />
      )}
    </section>
  );
}

export function FollowUpsPage() {
  const gt = useGT();
  const m = useMessages();
  const search = useSearch({ from: "/_chat/follow-ups" });
  const navigate = useNavigate({ from: "/follow-ups" });
  const showClosed = search.closed === true;
  const { stores, loadingClosed } = useFollowUpStores(search.id, showClosed);
  const selected =
    search.id === undefined
      ? null
      : (stores.flatMap((store) => {
          if (search.home !== undefined && store.environmentId !== search.home) return [];
          const followUp = store.followUps.find((candidate) => candidate.id === search.id);
          return followUp ? [{ store, followUp }] : [];
        })[0] ?? null);
  const selectedMissing =
    search.id !== undefined &&
    selected === null &&
    !loadingClosed &&
    stores.every((store) => !store.loading);
  const select = (id: FollowUpId) =>
    void navigate({ search: ({ home: _home, ...previous }) => ({ ...previous, id }) });
  const graph = search.view === "graph";
  const view = search.view === "ideas" ? "ideas" : "board";
  const selectNode = (node: string | null) =>
    void navigate({
      search: ({ node: _node, ...previous }) => ({
        ...previous,
        ...(node === null ? {} : { node }),
      }),
    });
  const noStores = (
    <Empty size="compact">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <ListTodoIcon />
        </EmptyMedia>
        <EmptyTitle>
          <T>No follow-up store connected</T>
        </EmptyTitle>
        <EmptyDescription>
          <T>None of the environments connected in this mode keeps follow-ups.</T>
        </EmptyDescription>
      </EmptyHeader>
    </Empty>
  );
  const listBody =
    stores.length === 0 ? (
      noStores
    ) : (
      <div className="flex flex-col gap-6">
        {stores.map((store) => (
          <FollowUpStoreList
            key={store.environmentId}
            store={store}
            showLabel={stores.length > 1}
            showClosed={showClosed}
            view={view}
            node={search.node ?? null}
            onSelectNode={selectNode}
            selectedId={search.id}
            onSelect={select}
          />
        ))}
      </div>
    );
  const loadedStores = stores.filter((store) => !store.loading && storeNote(store, m) === null);
  const graphHasNodes = loadedStores.some((store) =>
    store.followUps.some((followUp) => showClosed || !isFollowUpClosed(followUp)),
  );
  const graphBody =
    stores.length === 0 ? (
      <div className="p-6">{noStores}</div>
    ) : (
      <>
        <div className="flex shrink-0 flex-col gap-2 px-2 pt-3">
          {stores.map((store) => (
            <FollowUpStoreHeader
              key={store.environmentId}
              store={store}
              showLabel={stores.length > 1}
            />
          ))}
        </div>
        {graphHasNodes ? (
          <div className="min-h-0 flex-1">
            <FollowUpGraphView
              stores={loadedStores}
              showClosed={showClosed}
              selectedKey={
                selected === null
                  ? null
                  : followUpGraphKey(selected.store.environmentId, selected.followUp.id)
              }
              onSelectFollowUp={select}
            />
          </div>
        ) : stores.some((store) => store.loading) ? (
          <div className="flex flex-col gap-2 p-5">
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
          </div>
        ) : (
          <p className="p-5 text-body text-muted-foreground">
            <T>Nothing to follow up on. Agents add follow-ups here as they work.</T>
          </p>
        )}
      </>
    );
  const detailOpen = search.id !== undefined;
  const detailBody =
    selected !== null ? (
      <FollowUpDetail
        key={`${selected.store.environmentId}:${selected.followUp.id}`}
        homeEnvironmentId={selected.store.environmentId}
        followUp={selected.followUp}
        types={selected.store.types}
        followUps={selected.store.followUps}
        map={selected.store.map}
        titleOf={(id) =>
          selected.store.followUps.find((followUp) => followUp.id === id)?.title ?? null
        }
        onOpenFollowUp={select}
      />
    ) : selectedMissing ? (
      <Empty size="compact">
        <EmptyHeader>
          <EmptyTitle>
            <T>Follow-up not found</T>
          </EmptyTitle>
          <EmptyDescription>
            <T>It may live in an environment that is not connected in this mode.</T>
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    ) : (
      <div className="flex flex-col gap-3">
        <Skeleton className="h-6 w-2/3" />
        <Skeleton className="h-24 w-full" />
      </div>
    );

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <div className="@container/follow-ups flex min-h-0 flex-1 flex-col">
        <WorkspacePageHeader electron={isElectron}>
          <WorkspaceBreadcrumb ariaLabel={gt`Follow-ups breadcrumb`}>
            <WorkspaceBreadcrumbItem current={!detailOpen}>
              {detailOpen ? (
                <Link
                  to="/follow-ups"
                  search={{
                    ...(showClosed ? { closed: true as const } : {}),
                    ...(search.view === undefined ? {} : { view: search.view }),
                    ...(search.node === undefined ? {} : { node: search.node }),
                  }}
                >
                  <WorkspaceBreadcrumbText>
                    <T>Follow-ups</T>
                  </WorkspaceBreadcrumbText>
                </Link>
              ) : (
                <h1 className="truncate">
                  <T>Follow-ups</T>
                </h1>
              )}
            </WorkspaceBreadcrumbItem>
            {selected !== null ? (
              <>
                <WorkspaceBreadcrumbSeparator />
                <WorkspaceBreadcrumbItem current>
                  <h1 className="truncate">{selected.followUp.title}</h1>
                </WorkspaceBreadcrumbItem>
              </>
            ) : null}
          </WorkspaceBreadcrumb>
          <div className="min-w-0 flex-1" />
          <div className="shrink-0 [-webkit-app-region:no-drag]">
            <ToggleGroup
              aria-label={gt`Follow-ups view`}
              size="segmented"
              variant="segmented"
              value={[search.view ?? "list"]}
              onValueChange={(next) => {
                const picked = next[0];
                if (picked !== "list" && picked !== "graph" && picked !== "ideas") return;
                void navigate({
                  search: (previous) => ({
                    ...(previous.home === undefined ? {} : { home: previous.home }),
                    ...(previous.id === undefined ? {} : { id: previous.id }),
                    ...(previous.closed ? { closed: true as const } : {}),
                    ...(previous.node === undefined ? {} : { node: previous.node }),
                    ...(picked === "list" ? {} : { view: picked }),
                  }),
                });
              }}
            >
              <Toggle value="list">
                <T context="follow-ups shown as a list">List</T>
              </Toggle>
              <Toggle value="graph">
                <T context="follow-ups shown as a graph">Graph</T>
              </Toggle>
              <Toggle value="ideas">
                <T context="follow-ups that are only ideas">Ideas</T>
              </Toggle>
            </ToggleGroup>
          </div>
          <label className="flex shrink-0 items-center gap-2 text-body text-muted-foreground [-webkit-app-region:no-drag]">
            <Switch
              size="sm"
              checked={showClosed}
              onCheckedChange={(checked) =>
                void navigate({
                  search: (previous) => ({
                    ...(previous.home === undefined ? {} : { home: previous.home }),
                    ...(previous.id === undefined ? {} : { id: previous.id }),
                    ...(checked ? { closed: true as const } : {}),
                    ...(previous.view === undefined ? {} : { view: previous.view }),
                    ...(previous.node === undefined ? {} : { node: previous.node }),
                  }),
                })
              }
            />
            <T>Show closed</T>
          </label>
        </WorkspacePageHeader>
        {graph ? (
          <div className="flex min-h-0 flex-1">
            <div
              className={cn(
                "min-w-0 flex-1 flex-col",
                detailOpen ? "hidden @4xl/follow-ups:flex" : "flex",
              )}
            >
              {graphBody}
            </div>
            {detailOpen ? (
              <div className="min-w-0 flex-1 overflow-y-auto @4xl/follow-ups:w-120 @4xl/follow-ups:flex-none @4xl/follow-ups:border-l @4xl/follow-ups:border-divider">
                <WorkspacePageContainer>{detailBody}</WorkspacePageContainer>
              </div>
            ) : null}
          </div>
        ) : detailOpen ? (
          <div className="flex min-h-0 flex-1">
            <div className="hidden w-88 shrink-0 overflow-y-auto border-r border-divider px-2 pt-4 pb-12 @4xl/follow-ups:block">
              {listBody}
            </div>
            <div className="min-w-0 flex-1 overflow-y-auto">
              <WorkspacePageContainer>{detailBody}</WorkspacePageContainer>
            </div>
          </div>
        ) : (
          <div className="min-h-0 flex-1 overflow-y-auto">
            <WorkspacePageContainer>{listBody}</WorkspacePageContainer>
          </div>
        )}
      </div>
    </SidebarInset>
  );
}
