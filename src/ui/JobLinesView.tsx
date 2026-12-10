import { node, type ActionEvent, type JSX, type Node } from '@stencil-hq/tern';
import { layoutJobLines, type JobLineItem } from '../state/job_lines';
import { trayKey } from '../state/tray';

export interface JobLinesViewProps {
  readonly lines: readonly JobLineItem[];
  readonly hangs: boolean;
  readonly now?: number;
  readonly onOpenJobs: (jobId?: string) => void;
}

function parseJobsOpenRef(event: ActionEvent): string | undefined {
  if (typeof event.value === 'string') {
    return event.value || undefined;
  }
  if (event.act.startsWith('jobs.open=')) {
    return event.act.slice('jobs.open='.length) || undefined;
  }
  return undefined;
}

/**
 * Native `omp.hud.jobs` dock slot: renders up to 2 running background commands
 * as single-line tree branches under `omp.working`, plus `+N more` overflow.
 */
export function JobLinesView(props: JobLinesViewProps): JSX.Element | null {
  if (props.lines.length === 0) return null;
  const now = props.now ?? Date.now();
  const { shown, more } = layoutJobLines(props.lines);

  const rows: Node[] = shown.map(line =>
    node(
      'row',
      {
        key: trayKey(line.id),
        role: 'omp.hud.job',
        ref: line.id,
        status: line.queued ? 'queued' : 'running',
        gap: 'xs',
        align: 'center',
        aria: [line.name, line.tail].filter(Boolean).join(', '),
        actions: { click: `jobs.open=${line.id}` },
        onClick: () => props.onOpenJobs(line.id),
      },
      [
        ...(props.hangs ? [<text key="hook" role="omp.hud.job.hook" spans={[]} />] : []),
        <text
          key="dot"
          role={line.queued ? 'omp.hud.job.dot.queued' : 'omp.hud.job.dot'}
          spans={[]}
        />,
        <text
          key="name"
          role="omp.hud.job.name"
          text={line.name}
          wrap="none"
          truncate="end"
          shrink={1}
        />,
        <text
          key="tail"
          role="omp.hud.job.tail"
          spans={line.tail === '' ? [] : [{ t: line.tail, s: 'dim' }]}
          wrap="none"
          truncate="end"
          grow={1}
          shrink={1}
        />,
        <elapsed
          key="time"
          role="omp.hud.job.time"
          age={Math.max(0, now - line.start)}
          format="short"
        />,
      ],
    ),
  );

  if (more > 0) {
    rows.push(
      node(
        'row',
        {
          key: 'more',
          role: 'omp.hud.job.more',
          gap: 'xs',
          align: 'center',
          actions: { click: 'jobs.open' },
          onClick: () => props.onOpenJobs(undefined),
        },
        [
          ...(props.hangs ? [<text key="hook" role="omp.hud.job.hook" spans={[]} />] : []),
          <text spans={[{ t: `+${more} more`, s: 'dim' }]} wrap="none" />,
        ],
      ),
    );
  }

  return node(
    'col',
    {
      key: 'jobs',
      role: 'omp.hud.jobs',
      onAction: {
        'jobs.open': (ev: ActionEvent) => props.onOpenJobs(parseJobsOpenRef(ev)),
      },
    },
    rows,
  );
}
