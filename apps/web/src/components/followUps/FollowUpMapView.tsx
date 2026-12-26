import type { FollowUpMapLayout } from "@t3tools/client-runtime/state/follow-up-board";
import type { FollowUpMapNode } from "@t3tools/contracts/followUps";
import { T, useGT, part, plural } from "gt-react";
import { cn } from "~/lib/utils";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Text } from "../ui/text";

function NodeButton(props: {
  readonly node: FollowUpMapNode;
  readonly count: number;
  readonly selected: boolean;
  readonly strong?: boolean;
  readonly onSelect: (id: string | null) => void;
}) {
  const gt = useGT();
  return (
    <Button
      size="micro"
      variant={props.selected ? "secondary" : "ghost"}
      aria-pressed={props.selected}
      aria-label={gt`${plural(
        { count: props.count },
        {
          one: part`${{ node: props.node.label }}, ${{ count: props.count }} follow-up`,
          other: part`${{ node: props.node.label }}, ${{ count: props.count }} follow-ups`,
        },
      )}`}
      onClick={() => props.onSelect(props.selected ? null : props.node.id)}
      className="max-w-full justify-between"
    >
      <Text
        variant={props.strong ? "label" : "caption"}
        tone={props.count === 0 && !props.selected ? "dim" : "inherit"}
        truncate
      >
        {props.node.label}
      </Text>
      {props.count > 0 ? (
        <Badge size="sm" variant={props.selected ? "info" : "secondary"}>
          {props.count}
        </Badge>
      ) : null}
    </Button>
  );
}

/**
 * The user's machines as columns with what runs on them, outside services at the edge, and how
 * many follow-ups touch each. Choosing a node filters the board to it.
 */
export function FollowUpMapView(props: {
  readonly layout: FollowUpMapLayout;
  readonly counts: ReadonlyMap<string, number>;
  readonly selected: string | null;
  readonly onSelect: (id: string | null) => void;
}) {
  const gt = useGT();
  const { layout } = props;
  const column = (
    key: string,
    title: FollowUpMapNode | string,
    nodes: ReadonlyArray<FollowUpMapNode>,
    edge = false,
  ) => (
    <div
      key={key}
      className={cn(
        "flex w-40 shrink-0 flex-col gap-0.5",
        edge && "border-s border-dashed border-divider ps-3",
      )}
    >
      {typeof title === "string" ? (
        <Text variant="meta" tone="muted" render={<h3 className="px-1.5 pb-0.5" />}>
          {title}
        </Text>
      ) : (
        <NodeButton
          node={title}
          strong
          count={props.counts.get(title.id) ?? 0}
          selected={props.selected === title.id}
          onSelect={props.onSelect}
        />
      )}
      <div className="flex flex-col gap-0.5 ps-2">
        {nodes.map((node) => (
          <NodeButton
            key={node.id}
            node={node}
            count={props.counts.get(node.id) ?? 0}
            selected={props.selected === node.id}
            onSelect={props.onSelect}
          />
        ))}
      </div>
    </div>
  );
  return (
    <section
      aria-label={gt`Map of your setup`}
      className="flex flex-wrap gap-x-3 gap-y-4 rounded-card surface-card p-3"
    >
      {layout.columns.map((entry) =>
        column(
          entry.host === null ? "column:elsewhere" : `host:${entry.host.id}`,
          entry.host ?? gt`Elsewhere`,
          entry.nodes,
        ),
      )}
      {layout.externals.length > 0
        ? column("column:outside", gt`Outside services`, layout.externals, true)
        : null}
    </section>
  );
}

/** A follow-up's nodes lit on a small copy of the map, with their names beside it. */
export function FollowUpMapStrip(props: {
  readonly layout: FollowUpMapLayout;
  readonly lit: ReadonlySet<string>;
}) {
  const { layout, lit } = props;
  if (lit.size === 0) return null;
  const dot = (node: FollowUpMapNode) => (
    <span
      key={node.id}
      className={cn(
        "block size-1.5 rounded-full",
        lit.has(node.id) ? "bg-primary" : "bg-muted-foreground/20",
      )}
    />
  );
  const columns = [
    ...layout.columns.map((entry) => [...(entry.host ? [entry.host] : []), ...entry.nodes]),
    layout.externals,
  ].filter((nodes) => nodes.length > 0);
  const names = [...lit].flatMap((id) => {
    const node = layout.byId.get(id);
    // A host stays implied when one of its services is lit.
    if (node === undefined) return [];
    if (node.kind === "host" && [...lit].some((other) => layout.ancestors.get(other)?.[0] === id)) {
      return [];
    }
    const host = layout.ancestors
      .get(id)
      ?.find((ancestor) => layout.byId.get(ancestor)?.kind === "host");
    return [
      { id, label: node.label, host: host === undefined ? null : layout.byId.get(host)!.label },
    ];
  });
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5">
      <span aria-hidden className="flex shrink-0 items-start gap-1">
        {columns.map((nodes) => (
          <span key={nodes[0]!.id} className="flex flex-col gap-0.5">
            {nodes.map(dot)}
          </span>
        ))}
      </span>
      <span className="flex min-w-0 flex-wrap gap-1">
        <span className="sr-only">
          <T>Touches</T>
        </span>
        {names.map((name) => (
          <Badge key={name.id} variant="outline" size="sm">
            {name.label}
            {name.host !== null ? <span className="text-dim-foreground">{name.host}</span> : null}
          </Badge>
        ))}
      </span>
    </div>
  );
}
