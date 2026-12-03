import { node, type ActionEvent, type IconName, type JSX, type Node, type SpanData } from '@stencil-hq/tern';
import {
  formatTrayJobShortId,
  isTrayItemActive,
  TRAY_GLYPHS,
  trayKey,
  trayTone,
  type TapeLane,
  type TapeSpan,
  type TapeView,
  type TrayAgentDetail,
  type TrayAgentItem,
  type TrayDoing,
  type TrayDoneEntry,
  type TrayDoneItem,
  type TrayItem,
  type TrayJobItem,
  type TrayViewSnapshot,
  type TspTrayStatus,
} from '../state/tray';

const PEEK_OUT_LINES = 4;
const CARD_OUT_LINES = 2;

export interface TrayViewProps {
  readonly snapshot: TrayViewSnapshot | null;
  readonly now?: number;
  readonly onAction: (act: string, ref: string) => void;
}

export interface TapeOverlayViewProps {
  readonly view: TapeView;
  readonly onAction: (act: string, ref: string) => void;
}

function parseActionPayload(
  event: ActionEvent,
  fallbackAct?: string,
): { readonly act: string; readonly ref: string } {
  if (typeof event.value === 'string') {
    return { act: event.act, ref: event.value };
  }
  const eq = event.act.indexOf('=');
  if (eq >= 0) {
    return {
      act: event.act.slice(0, eq),
      ref: event.act.slice(eq + 1),
    };
  }
  return {
    act: fallbackAct ?? event.act,
    ref: '',
  };
}

function makeActionMap(
  names: readonly string[],
  onAction: (act: string, ref: string) => void,
): Record<string, (ev: ActionEvent) => void> {
  const map: Record<string, (ev: ActionEvent) => void> = {};
  for (const name of names) {
    map[name] = (ev: ActionEvent) => {
      const parsed = parseActionPayload(ev, name);
      onAction(parsed.act, parsed.ref);
    };
  }
  return map;
}

function Dot(props: { readonly status: TspTrayStatus; readonly waiting?: boolean }): JSX.Element {
  const glyph = TRAY_GLYPHS[props.status];
  const tone = trayTone(props.status);
  const span: SpanData =
    props.status === 'running' && !props.waiting
      ? { t: glyph, s: tone, fx: 'pulse' }
      : { t: glyph, s: tone };
  return <text key="dot" role="omp.tray.dot" spans={[span]} wrap="none" />;
}

function Clock(props: {
  readonly start: number;
  readonly duration: number | undefined;
  readonly now: number;
}): JSX.Element {
  const age = Math.max(0, Math.round(props.duration ?? props.now - props.start));
  return props.duration === undefined ? (
    <elapsed key="time" role="omp.tray.time" age={age} format="clock" />
  ) : (
    <elapsed key="time" role="omp.tray.time" age={age} stopped={age} format="clock" />
  );
}

function callSpans(doing: TrayDoing): SpanData[] {
  if (!doing.tool) return [{ t: doing.text }];
  const verb: SpanData = { t: doing.tool, s: 'strong' };
  return doing.text ? [verb, { t: ` ${doing.text}` }] : [verb];
}

function outcomeSpans(doing: TrayDoing): SpanData[] {
  if (doing.callFailed) return [{ t: 'failed', s: 'error' }];
  const spans: SpanData[] = [];
  if (doing.added > 0) spans.push({ t: `+${doing.added}`, s: 'success mono' });
  if (doing.removed > 0) {
    if (spans.length > 0) spans.push({ t: ' ' });
    spans.push({ t: `−${doing.removed}`, s: 'error mono' });
  }
  return spans;
}

function DoingRow(props: { readonly item: TrayAgentItem }): JSX.Element {
  const outcome = outcomeSpans(props.item);
  return (
    <row
      key="doing"
      role="omp.tray.doing"
      gap="sm"
      align="center"
      tone={props.item.status === 'failed' ? 'error' : undefined}
    >
      <text
        key="call"
        role="omp.tray.call"
        spans={callSpans(props.item)}
        wrap="none"
        truncate="end"
        grow={1}
        shrink={1}
      />
      {outcome.length > 0 ? (
        <text key="outcome" role="omp.tray.outcome" spans={outcome} wrap="none" shrink={0} />
      ) : null}
    </row>
  );
}

interface CardActSpec {
  readonly key: string;
  readonly text: string;
  readonly actName: string;
  readonly ref: string;
}

function resolveCardActs(item: TrayAgentItem | TrayJobItem): readonly CardActSpec[] {
  if (item.item === 'job') {
    if (item.status === 'failed') {
      return [
        {
          key: 'thread',
          text: 'Output',
          actName: 'tray.thread',
          ref: item.ref,
        },
      ];
    }
    return [];
  }
  if (item.status === 'done') {
    return [
      {
        key: 'thread',
        text: 'Result',
        actName: 'tray.thread',
        ref: item.ref,
      },
    ];
  }
  return [];
}

function FleetLines(props: {
  readonly item: TrayAgentItem | TrayJobItem;
  readonly onAction: (act: string, ref: string) => void;
}): JSX.Element[] {
  const out: JSX.Element[] = [];
  const { item, onAction } = props;
  if (item.status === 'failed' && item.why !== '') {
    out.push(
      <text
        key="why"
        role="omp.tray.why"
        text={item.why}
        wrap="none"
        truncate="end"
        tone="error"
      />,
    );
  }
  const acts = resolveCardActs(item);
  if (acts.length > 0) {
    out.push(
      <row key="acts" role="omp.tray.acts" gap="xs" align="center">
        {acts.map(act => (
          <button
            key={act.key}
            text={act.text}
            size="sm"
            variant="default"
            actions={{ click: `${act.actName}=${act.ref}` }}
            onClick={() => onAction(act.actName, act.ref)}
          />
        ))}
      </row>,
    );
  }
  return out;
}

function buildAgentCardNode(
  item: TrayAgentItem,
  now: number,
  onAction: (act: string, ref: string) => void,
): Node {
  const children: JSX.Element[] = [
    <row key="head" role="omp.tray.head" gap="xs" align="center">
      <Dot status={item.status} waiting={item.waiting} />
      <text key="name" role="omp.tray.name" text={item.name} wrap="none" truncate="end" grow={1} />
      {item.unread > 0 ? (
        <badge key="unread" role="omp.tray.unread" text={String(item.unread)} tone="warning" />
      ) : null}
      <Clock start={item.start} duration={item.duration} now={now} />
      {item.tools !== undefined ? (
        <row key="tools" role="omp.tray.tools" align="center">
          <text key="count" spans={[{ t: ' · ', s: 'dim' }, { t: String(item.tools) }]} wrap="none" />
          <icon key="icon" name="gear" tone="muted" />
        </row>
      ) : null}
    </row>,
    <DoingRow item={item} />,
    <row key="meta" role="omp.tray.meta" gap="sm" align="center">
      {item.model !== '' ? (
        <text
          key="model"
          role="omp.tray.model"
          text={item.model}
          wrap="none"
          truncate="end"
          grow={1}
          shrink={1}
        />
      ) : null}
      {item.stats !== '' ? (
        <text key="stats" role="omp.tray.stats" text={item.stats} wrap="none" />
      ) : null}
    </row>,
    ...FleetLines({ item, onAction }),
  ];

  return node(
    'col',
    {
      key: trayKey(item.key),
      role: 'omp.tray.card',
      item: 'agent',
      ref: item.ref,
      status: item.status,
      tone: trayTone(item.status),
      acted: item.acted,
      ...(item.waiting ? { waiting: true } : {}),
      ...(item.look ? {} : { look: false }),
      aria: item.aria,
      onAction: makeActionMap(['tray.open', 'tray.peek', 'tray.thread', 'tray.dismiss'], onAction),
    },
    children,
  );
}

function tailOutputLines(output: string, maxLines: number): string {
  if (!output) return '';
  const parts = output.split('\n').filter(Boolean);
  return parts.slice(-maxLines).join('\n');
}

function buildJobCardNode(
  item: TrayJobItem,
  now: number,
  onAction: (act: string, ref: string) => void,
): Node {
  const outText = tailOutputLines(item.output, CARD_OUT_LINES);
  const shortId = formatTrayJobShortId(item.ref);
  const showOut = outText !== '' && !(item.status === 'failed' && item.why !== '');
  const children: JSX.Element[] = [
    <row key="head" role="omp.tray.head" gap="xs" align="center">
      <Dot status={item.status} />
      <text key="name" role="omp.tray.name" text={item.name} wrap="none" truncate="end" grow={1} />
      {shortId !== '' ? <text key="id" role="omp.tray.id" text={shortId} wrap="none" /> : null}
      <Clock start={item.start} duration={item.duration} now={now} />
    </row>,
    ...(showOut
      ? [
          <text
            key="out"
            role="omp.tray.out"
            text={outText}
            wrap="none"
            truncate="end"
            tone={item.status === 'failed' ? 'error' : undefined}
          />,
        ]
      : []),
    ...FleetLines({ item, onAction }),
  ];

  return node(
    'col',
    {
      key: trayKey(item.key),
      role: 'omp.tray.card',
      item: 'job',
      ref: item.ref,
      status: item.status,
      tone: trayTone(item.status),
      ...(item.look ? {} : { look: false }),
      aria: item.aria,
      onAction: makeActionMap(['tray.open', 'tray.peek', 'tray.thread', 'tray.dismiss'], onAction),
    },
    children,
  );
}

function buildDoneCardNode(
  item: TrayDoneItem,
  onAction: (act: string, ref: string) => void,
): Node {
  return node(
    'col',
    {
      key: trayKey(item.key),
      role: 'omp.tray.card',
      item: 'done',
      ref: item.ref,
      status: item.status,
      tone: trayTone(item.status),
      aria: item.aria,
      onAction: makeActionMap(['tray.peek'], onAction),
    },
    [
      <row key="head" role="omp.tray.head" gap="xs" align="center">
        <Dot status="done" />
        <text key="name" role="omp.tray.name" text={item.name} wrap="none" truncate="end" grow={1} />
      </row>,
      <text key="doing" role="omp.tray.doing" spans={[{ t: item.names }]} wrap="none" truncate="end" />,
    ],
  );
}

function PeekButton(props: {
  readonly nodeKey: string;
  readonly text: string;
  readonly actName: string;
  readonly refValue: string;
  readonly icon?: IconName;
  readonly label?: string;
  readonly keys?: readonly string[];
  readonly onAction: (act: string, ref: string) => void;
}): JSX.Element {
  return (
    <button
      key={props.nodeKey}
      text={props.text}
      size="sm"
      actions={{ click: `${props.actName}=${props.refValue}` }}
      onClick={() => props.onAction(props.actName, props.refValue)}
      {...(props.icon ? { icon: props.icon } : {})}
      {...(props.label ? { aria: props.label, title: props.label } : {})}
      {...(props.keys ? { keys: props.keys } : {})}
    />
  );
}

function buildPeekButtons(
  item: TrayItem,
  onAction: (act: string, ref: string) => void,
): JSX.Element[] {
  const closeBtn = (
    <PeekButton
      nodeKey="close"
      text=""
      actName="tray.peek"
      refValue=""
      icon="x"
      label="Close"
      onAction={onAction}
    />
  );
  if (item.item === 'done') return [closeBtn];

  const buttons: JSX.Element[] = [];
  if (item.item === 'job' || item.openable) {
    buttons.push(
      <PeekButton
        nodeKey="open"
        text="Open"
        actName="tray.open"
        refValue={item.ref}
        keys={['enter']}
        onAction={onAction}
      />,
    );
  }
  if (!isTrayItemActive(item.status)) {
    buttons.push(
      <PeekButton
        nodeKey="dismiss"
        text="Dismiss"
        actName="tray.dismiss"
        refValue={item.ref}
        onAction={onAction}
      />,
    );
  }
  buttons.push(closeBtn);
  return buttons;
}

function peekMeta(item: TrayItem): string {
  if (item.item === 'agent') {
    const tools =
      item.tools === undefined
        ? ''
        : `${item.tools} ${item.tools === 1 ? 'tool' : 'tools'}`;
    return [item.type, item.model, tools, item.stats].filter(Boolean).join(' · ');
  }
  return item.item === 'job' ? item.command : '';
}

function buildDoneEntryNode(
  entry: TrayDoneEntry,
  onAction: (act: string, ref: string) => void,
): Node {
  const aria = [entry.name, entry.status, entry.meta, entry.line].filter(Boolean).join(', ');
  return node(
    'row',
    {
      key: trayKey(entry.id),
      role: 'omp.tray.done.item',
      ref: entry.id,
      status: entry.status,
      gap: 'xs',
      align: 'center',
      aria,
      ...(entry.openable
        ? {
            actions: { click: `tray.open=${entry.id}` },
            onClick: () => onAction('tray.open', entry.id),
          }
        : {}),
    },
    [
      <Dot status={entry.status} />,
      <text key="name" role="omp.tray.name" text={entry.name} wrap="none" truncate="end" shrink={1} />,
      entry.meta !== '' ? (
        <text key="meta" role="omp.tray.meta" spans={[{ t: entry.meta, s: 'dim' }]} wrap="none" />
      ) : null,
      entry.line !== '' ? (
        <text
          key="line"
          role="omp.tray.line"
          text={entry.line}
          wrap="none"
          truncate="end"
          grow={1}
          shrink={1}
        />
      ) : null,
    ],
  );
}

function buildPeekNode(
  item: TrayItem,
  detail: TrayAgentDetail | undefined,
  now: number,
  onAction: (act: string, ref: string) => void,
): Node {
  const meta = peekMeta(item);
  const bodyChildren: JSX.Element[] = [];

  if (item.item === 'agent') {
    if (detail?.task) {
      bodyChildren.push(
        <text key="task" role="omp.tray.peek.task" text={detail.task} wrap="none" truncate="end" />,
      );
    }
    if (detail && detail.tail.length > 0) {
      bodyChildren.push(
        <col key="tail" role="omp.tray.tail">
          {detail.tail.map((ev, index) =>
            node(
              'row',
              {
                key: String(index),
                role: 'omp.tray.ev',
                state: ev.state,
                gap: 'xs',
                align: 'center',
              },
              [
                <text key="tool" role="omp.tray.ev.tool" text={ev.tool} wrap="none" />,
                <text
                  key="text"
                  role="omp.tray.ev.text"
                  text={ev.text}
                  wrap="none"
                  truncate="end"
                  grow={1}
                />,
                ev.age !== undefined ? (
                  <elapsed key="time" role="omp.tray.time" age={Math.round(ev.age)} format="clock" />
                ) : null,
              ],
            ),
          )}
        </col>,
      );
    }
  } else if (item.item === 'job') {
    const outText = tailOutputLines(item.output, PEEK_OUT_LINES);
    if (outText) {
      bodyChildren.push(
        <text
          key="out"
          role="omp.tray.out"
          text={outText}
          wrap="none"
          truncate="end"
          tone={item.status === 'failed' ? 'error' : undefined}
        />,
      );
    }
  } else {
    const earlier = item.count - item.entries.length;
    bodyChildren.push(
      <col key="done" role="omp.tray.done">
        {item.entries.map(entry => buildDoneEntryNode(entry, onAction))}
        {earlier > 0 ? (
          <text key="more" role="omp.tray.done.more" text={`+${earlier} earlier`} wrap="none" />
        ) : null}
      </col>,
    );
  }

  return node(
    'col',
    {
      key: 'peek',
      role: 'omp.tray.peek',
      ref: item.ref,
    },
    [
      <row key="head" role="omp.tray.peek.head" gap="xs" align="center">
        <Dot status={item.status} waiting={item.item === 'agent' ? item.waiting : undefined} />
        <text key="name" role="omp.tray.name" text={item.name} wrap="none" truncate="end" shrink={1} />
        {meta !== '' ? (
          <text
            key="meta"
            role="omp.tray.peek.meta"
            text={meta}
            wrap="none"
            truncate="end"
            grow={1}
            shrink={1}
          />
        ) : null}
        {item.item !== 'done' ? (
          <Clock start={item.start} duration={item.duration} now={now} />
        ) : null}
        {buildPeekButtons(item, onAction)}
      </row>,
      ...bodyChildren,
    ],
  );
}

/**
 * Native `omp.tray` dock view. Renders `hidden: true` when empty so Tern
 * tracks the tray seat cleanly without stale frames.
 */
export function TrayView(props: TrayViewProps): JSX.Element {
  const { snapshot, onAction } = props;
  const now = props.now ?? Date.now();
  const items = snapshot?.items ?? [];
  const peeked =
    snapshot?.peekRef !== undefined
      ? items.find(item => item.ref === snapshot.peekRef)
      : undefined;
  const isEmpty = items.length === 0 && peeked === undefined;

  const cardNodes = items.map(item =>
    item.item === 'agent'
      ? buildAgentCardNode(item, now, onAction)
      : item.item === 'job'
        ? buildJobCardNode(item, now, onAction)
        : buildDoneCardNode(item, onAction),
  );
  const peekNode = peeked
    ? buildPeekNode(peeked, snapshot?.peekDetail, now, onAction)
    : null;

  return node(
    'col',
    {
      key: 'tray',
      role: 'omp.tray',
      hub: true,
      ...(isEmpty ? { hidden: true } : {}),
      ...(!isEmpty && snapshot?.quiet ? { quiet: true } : {}),
      ...(!isEmpty && snapshot?.main ? { main: snapshot.main } : {}),
      ...(snapshot && snapshot.focusSeq > 0 ? { focus: snapshot.focusSeq } : {}),
      ...(peeked ? { peek: peeked.ref } : {}),
      onAction: makeActionMap(
        [
          'tray.open',
          'tray.peek',
          'tray.thread',
          'tray.dismiss',
          'fleet.tape',
          'agents.open',
          'jobs.open',
        ],
        onAction,
      ),
    },
    peekNode ? [...cardNodes, peekNode] : cardNodes,
  );
}

function buildTapeSpanNode(span: TapeSpan, index: number): Node {
  return node('row', {
    key: `${span.t0}:${index}`,
    role: 'omp.tape.span',
    t0: span.t0,
    ...(span.t1 !== undefined ? { t1: span.t1 } : {}),
    state: span.state,
    label: span.label,
    ...(span.target ? { target: span.target } : {}),
    ...(span.tool ? { tool: span.tool } : {}),
  });
}

function buildTapeLaneNode(lane: TapeLane): Node {
  return node(
    'col',
    {
      key: trayKey(`${lane.kind}:${lane.ref}`),
      role: 'omp.tape.lane',
      ref: lane.ref,
      name: lane.name,
      kind: lane.kind,
      status: lane.status,
      ...(lane.meta ? { meta: lane.meta } : {}),
    },
    lane.spans.map((span, idx) => buildTapeSpanNode(span, idx)),
  );
}

/**
 * Fullscreen modal Work Tape overlay (`omp.overlay.tape` + `omp.tape`).
 */
export function TapeOverlayView(props: TapeOverlayViewProps): JSX.Element {
  const { view, onAction } = props;
  const tapeNode = node(
    'col',
    {
      key: 'tape',
      role: 'omp.tape',
      start: view.start,
      now: view.now,
      follow: true,
      onAction: makeActionMap(
        ['fleet.tape', 'tray.thread', 'tray.open', 'tray.peek'],
        onAction,
      ),
    },
    view.lanes.map(lane => buildTapeLaneNode(lane)),
  );

  return (
    <overlay key="tape" role="omp.overlay.tape" size="full" modal>
      {tapeNode}
    </overlay>
  );
}
